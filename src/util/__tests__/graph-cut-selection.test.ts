import { describe, expect, it } from 'vitest';
import {
  COST_MODEL,
  GraphCutJob,
  GraphCutSolver,
  HARD_CAPACITY,
  MAX_NODES,
  SEED_BACKGROUND,
  SEED_FOREGROUND,
  SEED_NONE,
  blockGroups,
  bruteForceLabelling,
  buildSelectionProblem,
  contractProblem,
  cutCapacity,
  energyOf,
  expandLabels,
  graphCutKey,
  keepConnected,
  planSelectionWindow,
  problemWorkspaceBytes,
  selectRegion,
  slicGroups,
  solveProblem,
  validateProblem,
  type GraphCutRegion,
  type GraphCutRequest,
  type GraphProblem,
  type ImageRgba,
  type Rect,
} from '../graph-cut.ts';
import {
  createContiguousFloodFillWorkspace,
  getIndex,
  getPixelColor,
  getToleranceDistance,
  visitContiguousMaskPixels,
} from '../flood-fill.ts';

function lcg(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function pick(random: () => number, count: number): number {
  return Math.floor(random() * count);
}

const OBJECT = [200, 60, 60, 255];
const BACKGROUND = [60, 60, 200, 255];

type Fixture = { name: string; image: ImageRgba; truth: Uint8Array; seeds: Array<{ x: number; y: number }> };

const SIZE = 48;

function fixture(
  name: string,
  colour: (x: number, y: number) => number[],
  inside: (x: number, y: number) => boolean,
  seeds: Array<{ x: number; y: number }>
): Fixture {
  const data = new Uint8ClampedArray(SIZE * SIZE * 4);
  const truth = new Uint8Array(SIZE * SIZE);
  for (let y = 0; y < SIZE; y += 1) {
    for (let x = 0; x < SIZE; x += 1) {
      data.set(colour(x, y), (y * SIZE + x) * 4);
      truth[y * SIZE + x] = inside(x, y) ? 1 : 0;
    }
  }
  return { name, image: { width: SIZE, height: SIZE, data }, truth, seeds };
}

const inDisc = (cx: number, cy: number, r: number) => (x: number, y: number) => (x - cx) ** 2 + (y - cy) ** 2 <= r * r;

function stroke(x0: number, x1: number, y: number, step = 2): Array<{ x: number; y: number }> {
  const out: Array<{ x: number; y: number }> = [];
  for (let x = x0; x <= x1; x += step) out.push({ x, y });
  return out;
}

function noisy(
  name: string,
  amplitude: number,
  seed: number,
  inside: [number[], number[]],
  seeds: Array<{ x: number; y: number }>
): Fixture {
  const random = lcg(seed);
  const cache = new Map<number, number[]>();
  const clamp = (v: number) => Math.max(0, Math.min(255, v));
  const disc = inDisc(24, 24, 14);
  return fixture(
    name,
    (x, y) => {
      const key = y * SIZE + x;
      if (!cache.has(key)) {
        const base = disc(x, y) ? inside[0] : inside[1];
        const jitter = () => Math.floor((random() - 0.5) * amplitude);
        cache.set(key, [clamp(base[0] + jitter()), clamp(base[1] + jitter()), clamp(base[2] + jitter()), 255]);
      }
      return cache.get(key)!;
    },
    disc,
    seeds
  );
}

const holeInside = (x: number, y: number) =>
  x >= 8 && x < 40 && y >= 8 && y < 40 && !(x >= 19 && x < 29 && y >= 19 && y < 29);
const thinInside = (x: number, y: number) => (x >= 6 && x < 26 && y >= 14 && y < 34) || (y === 24 && x >= 26 && x < 45);

const FIXTURES: Record<string, Fixture> = {
  disc: fixture('disc', (x, y) => (inDisc(24, 24, 14)(x, y) ? OBJECT : BACKGROUND), inDisc(24, 24, 14), [
    { x: 24, y: 24 },
    { x: 25, y: 24 },
    { x: 24, y: 25 },
  ]),
  gradient: fixture(
    'gradient',
    (x, y) => (inDisc(24, 24, 16)(x, y) ? [230 - 4 * (x - 8), 60, 60, 255] : [90, 60, 140, 255]),
    inDisc(24, 24, 16),
    stroke(12, 36, 24)
  ),
  hole: fixture('hole', (x, y) => (holeInside(x, y) ? OBJECT : BACKGROUND), holeInside, [
    { x: 10, y: 12 },
    { x: 10, y: 20 },
    { x: 10, y: 28 },
    { x: 12, y: 16 },
  ]),
  thin: fixture('thin', (x, y) => (thinInside(x, y) ? OBJECT : BACKGROUND), thinInside, [
    { x: 12, y: 20 },
    { x: 14, y: 26 },
    { x: 18, y: 24 },
  ]),
  noise120: noisy('noise120', 120, 125, [OBJECT, BACKGROUND], stroke(18, 30, 24, 1)),
  noise200: noisy('noise200', 200, 205, [OBJECT, BACKGROUND], stroke(18, 30, 24, 1)),
  weakNoise100: noisy(
    'weakNoise100',
    100,
    109,
    [
      [150, 60, 60, 255],
      [100, 60, 60, 255],
    ],
    stroke(18, 30, 24, 1)
  ),
};

function floodUnion(fx: Fixture, tolerance: number): Uint8Array {
  const { width, height } = fx.image;
  const workspace = createContiguousFloodFillWorkspace(width * height);
  const out = new Uint8Array(width * height);
  const imageData = fx.image as unknown as ImageData;
  const distance = getToleranceDistance(tolerance);
  for (const seed of fx.seeds) {
    const colour = getPixelColor(imageData.data, getIndex(seed.x, seed.y, width));
    visitContiguousMaskPixels(imageData, seed.x, seed.y, colour, distance, workspace, (pixel) => {
      out[pixel] = 1;
    });
  }
  return out;
}

function graphCutMask(fx: Fixture, tolerance: number, extra: Partial<GraphCutRequest> = {}): Uint8Array {
  const result = selectRegion(fx.image, { revision: 1, seeds: fx.seeds, tolerance, margin: 100, ...extra });
  if (result.kind !== 'region') throw new Error(`expected a region, got ${result.kind}`);
  const out = new Uint8Array(SIZE * SIZE);
  for (let y = 0; y < result.window.height; y += 1) {
    for (let x = 0; x < result.window.width; x += 1) {
      if (result.mask[y * result.window.width + x]) out[(result.window.y + y) * SIZE + result.window.x + x] = 1;
    }
  }
  return out;
}

/** An image whose pixels can be written, which `ImageRgba` (any array-like) does not promise. */
function paintable(width: number, height: number): { image: ImageRgba; data: Uint8ClampedArray } {
  const data = new Uint8ClampedArray(width * height * 4);
  return { image: { width, height, data }, data };
}

function iou(a: Uint8Array, b: Uint8Array): number {
  let both = 0;
  let either = 0;
  for (let k = 0; k < a.length; k += 1) {
    if (a[k] && b[k]) both += 1;
    if (a[k] || b[k]) either += 1;
  }
  return either === 0 ? 1 : both / either;
}

function best(score: (tolerance: number) => number, tolerances: number[]): { value: number; tolerance: number } {
  let value = -1;
  let at = 0;
  for (const tolerance of tolerances) {
    const v = score(tolerance);
    if (v > value) {
      value = v;
      at = tolerance;
    }
  }
  return { value, tolerance: at };
}

const FLOOD_TOLERANCES = Array.from({ length: 51 }, (_, k) => k * 2);
const GRAPH_TOLERANCES = Array.from({ length: 21 }, (_, k) => k * 2);

// ---------------------------------------------------------------------------------------------------------------
// Contraction
// ---------------------------------------------------------------------------------------------------------------

function randomProblem(random: () => number, nodeCount: number): GraphProblem {
  const links: Array<[number, number, number]> = [];
  for (let a = 0; a < nodeCount; a += 1) {
    for (let b = a + 1; b < nodeCount; b += 1) if (random() < 0.4) links.push([a, b, pick(random, 12)]);
  }
  const seeds = Array.from({ length: nodeCount }, () => {
    const r = random();
    return r < 0.12 ? SEED_FOREGROUND : r < 0.24 ? SEED_BACKGROUND : SEED_NONE;
  });
  return {
    nodeCount,
    costBackground: Int32Array.from({ length: nodeCount }, () => pick(random, 10)),
    costForeground: Int32Array.from({ length: nodeCount }, () => pick(random, 10)),
    seeds: Uint8Array.from(seeds),
    linkA: Int32Array.from(links.map((l) => l[0])),
    linkB: Int32Array.from(links.map((l) => l[1])),
    linkWeight: Int32Array.from(links.map((l) => l[2])),
  };
}

/** The lowest energy among labellings that are constant on every group and keep the seeds, by exhaustion. */
function bestConstantOnGroups(problem: GraphProblem, groupOf: ArrayLike<number>, groupCount: number): number {
  let lowest = Infinity;
  const labels = new Uint8Array(problem.nodeCount);
  for (let bits = 0; bits < 1 << groupCount; bits += 1) {
    for (let node = 0; node < problem.nodeCount; node += 1) labels[node] = (bits >> groupOf[node]) & 1;
    const { energy, violations } = energyOf(problem, labels);
    if (violations === 0 && energy < lowest) lowest = energy;
  }
  return lowest;
}

describe('contraction', () => {
  it('has the best labelling that is constant on every group as its minimum, and the same energy once expanded', () => {
    const random = lcg(21);
    for (let trial = 0; trial < 300; trial += 1) {
      const problem = randomProblem(random, 3 + pick(random, 9));
      const groups = 1 + pick(random, 5);
      const groupOf = Int32Array.from({ length: problem.nodeCount }, () => pick(random, groups));
      const contraction = contractProblem(problem, groupOf, groups);
      validateProblem(contraction.problem);
      const coarse = solveProblem(contraction.problem);
      expect(coarse.energy).toBe(bestConstantOnGroups(problem, contraction.groupOf, contraction.groupCount));
      const expanded = expandLabels(contraction, coarse.labels);
      expect(energyOf(problem, expanded)).toEqual({ energy: coarse.energy, violations: 0 });
      // A labelling that is constant on groups can never beat the free optimum.
      expect(coarse.energy).toBeGreaterThanOrEqual(bruteForceLabelling(problem).energy);
    }
  });

  it('is the problem itself when every node is its own group', () => {
    const random = lcg(22);
    for (let trial = 0; trial < 60; trial += 1) {
      const problem = randomProblem(random, 3 + pick(random, 8));
      const groupOf = Int32Array.from({ length: problem.nodeCount }, (_, k) => k);
      const contraction = contractProblem(problem, groupOf, problem.nodeCount);
      expect(contraction.groupCount).toBe(problem.nodeCount);
      expect([...contraction.problem.costBackground]).toEqual([...problem.costBackground]);
      expect([...contraction.problem.costForeground]).toEqual([...problem.costForeground]);
      expect([...contraction.problem.seeds]).toEqual([...problem.seeds]);
      expect(solveProblem(contraction.problem).energy).toBe(solveProblem(problem).energy);
      expect([...expandLabels(contraction, solveProblem(contraction.problem).labels)]).toEqual([
        ...solveProblem(problem).labels,
      ]);
    }
  });

  it('sums costs inside a group and weights between two groups, and drops the weights inside one', () => {
    const problem: GraphProblem = {
      nodeCount: 4,
      costBackground: Int32Array.from([1, 2, 3, 4]),
      costForeground: Int32Array.from([10, 20, 30, 40]),
      seeds: Uint8Array.from([SEED_FOREGROUND, SEED_NONE, SEED_NONE, SEED_BACKGROUND]),
      linkA: Int32Array.from([0, 1, 1, 2, 0]),
      linkB: Int32Array.from([1, 2, 3, 3, 3]),
      linkWeight: Int32Array.from([5, 7, 11, 13, 17]),
    };
    // Groups: {0, 1} and {2, 3}. Links 0-1 is inside group 0, 2-3 inside group 1; 1-2, 1-3 and 0-3 cross.
    const contraction = contractProblem(problem, [0, 0, 1, 1], 2);
    // Group 1 holds a background seed and group 0 a foreground seed: no conflict, no split.
    expect(contraction.groupCount).toBe(2);
    expect([...contraction.groupOf]).toEqual([0, 0, 1, 1]);
    expect([...contraction.problem.costBackground]).toEqual([3, 7]);
    expect([...contraction.problem.costForeground]).toEqual([30, 70]);
    expect([...contraction.problem.seeds]).toEqual([SEED_FOREGROUND, SEED_BACKGROUND]);
    expect([...contraction.problem.linkA]).toEqual([0]);
    expect([...contraction.problem.linkB]).toEqual([1]);
    expect([...contraction.problem.linkWeight]).toEqual([7 + 11 + 17]);
  });

  it('splits a group that holds both kinds of seed into single nodes, and keeps the ids dense', () => {
    const problem: GraphProblem = {
      nodeCount: 5,
      costBackground: new Int32Array(5),
      costForeground: new Int32Array(5),
      seeds: Uint8Array.from([SEED_FOREGROUND, SEED_BACKGROUND, SEED_NONE, SEED_NONE, SEED_NONE]),
      linkA: Int32Array.from([0, 1, 2, 3]),
      linkB: Int32Array.from([1, 2, 3, 4]),
      linkWeight: Int32Array.from([1, 1, 1, 1]),
    };
    const contraction = contractProblem(problem, [0, 0, 0, 1, 1], 2);
    expect(contraction.groupCount).toBe(4);
    expect(new Set(contraction.groupOf).size).toBe(4);
    expect(contraction.groupOf[0]).not.toBe(contraction.groupOf[1]);
    expect(contraction.groupOf[1]).not.toBe(contraction.groupOf[2]);
    expect(contraction.groupOf[3]).toBe(contraction.groupOf[4]);
    expect(Math.max(...contraction.groupOf)).toBe(3);
    // The foreground seed's group and the background seed's group are separate and both hold their seed.
    expect(contraction.problem.seeds[contraction.groupOf[0]]).toBe(SEED_FOREGROUND);
    expect(contraction.problem.seeds[contraction.groupOf[1]]).toBe(SEED_BACKGROUND);
    expect(solveProblem(contraction.problem).labels[contraction.groupOf[0]]).toBe(1);
    expect(solveProblem(contraction.problem).labels[contraction.groupOf[1]]).toBe(0);
  });

  it('forgets a group that lost all its members to a split', () => {
    const problem: GraphProblem = {
      nodeCount: 3,
      costBackground: new Int32Array(3),
      costForeground: new Int32Array(3),
      seeds: Uint8Array.from([SEED_FOREGROUND, SEED_BACKGROUND, SEED_NONE]),
      linkA: new Int32Array(0),
      linkB: new Int32Array(0),
      linkWeight: new Int32Array(0),
    };
    const contraction = contractProblem(problem, [0, 0, 1], 3);
    // Group 0 splits into two nodes; group 1 stays; group 2 was never used.
    expect(contraction.groupCount).toBe(3);
    expect([...contraction.groupOf].sort()).toEqual([0, 1, 2]);
  });

  it('refuses a grouping that is not a function onto its groups', () => {
    const problem = randomProblem(lcg(23), 4);
    expect(() => contractProblem(problem, [0, 0, 0], 1)).toThrow(RangeError);
    expect(() => contractProblem(problem, [0, 0, 0, 1], 1)).toThrow(RangeError);
    expect(() => contractProblem(problem, [0, 0, 0, -1], 2)).toThrow(RangeError);
    expect(() => contractProblem(problem, [0, 0, 0, 0.5], 2)).toThrow(RangeError);
    expect(() => contractProblem(problem, [0, 0, 0, 0], 1)).not.toThrow();
  });

  it('refuses a group that costs more than a 31-bit number', () => {
    const big = 2 ** 30 + 5;
    const problem: GraphProblem = {
      nodeCount: 2,
      costBackground: Int32Array.from([big, big]),
      costForeground: new Int32Array(2),
      seeds: new Uint8Array(2),
      linkA: new Int32Array(0),
      linkB: new Int32Array(0),
      linkWeight: new Int32Array(0),
    };
    expect(() => contractProblem(problem, [0, 0], 1)).toThrow(RangeError);
    expect(() => contractProblem(problem, [0, 1], 2)).not.toThrow();
    const heavyLinks: GraphProblem = {
      nodeCount: 3,
      costBackground: new Int32Array(3),
      costForeground: new Int32Array(3),
      seeds: new Uint8Array(3),
      linkA: Int32Array.from([0, 1]),
      linkB: Int32Array.from([2, 2]),
      linkWeight: Int32Array.from([big, big]),
    };
    expect(() => contractProblem(heavyLinks, [0, 0, 1], 2)).toThrow(RangeError);
  });

  it('expands labels back to every node', () => {
    const problem = randomProblem(lcg(24), 6);
    const contraction = contractProblem(problem, [0, 1, 2, 0, 1, 2], 3);
    expect([...expandLabels(contraction, [1, 0, 1])]).toEqual([1, 0, 1, 1, 0, 1]);
    expect([...expandLabels(contraction, [0, 0, 0])]).toEqual([0, 0, 0, 0, 0, 0]);
    expect([...expandLabels(contraction, [2, 0, 1])]).toEqual([0, 0, 1, 0, 0, 1]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Groupings
// ---------------------------------------------------------------------------------------------------------------

function purity(groupOf: ArrayLike<number>, truth: Uint8Array): number {
  const counts = new Map<number, [number, number]>();
  for (let k = 0; k < truth.length; k += 1) {
    const entry = counts.get(groupOf[k]) ?? [0, 0];
    entry[truth[k]] += 1;
    counts.set(groupOf[k], entry);
  }
  let pure = 0;
  for (const [zero, one] of counts.values()) pure += Math.max(zero, one);
  return pure / truth.length;
}

describe('groupings', () => {
  it('cuts blocks that cover every pixel once, the last row and column smaller', () => {
    const { groupOf, groupCount } = blockGroups(7, 5, 3);
    expect(groupCount).toBe(3 * 2);
    expect([...groupOf]).toEqual([
      0, 0, 0, 1, 1, 1, 2, 0, 0, 0, 1, 1, 1, 2, 0, 0, 0, 1, 1, 1, 2, 3, 3, 3, 4, 4, 4, 5, 3, 3, 3, 4, 4, 4, 5,
    ]);
    expect(blockGroups(4, 4, 1).groupCount).toBe(16);
    expect(blockGroups(4, 4, 8).groupCount).toBe(1);
    expect(() => blockGroups(0, 4, 2)).toThrow(RangeError);
    expect(() => blockGroups(4, 0, 2)).toThrow(RangeError);
    expect(() => blockGroups(4.5, 4, 2)).toThrow(RangeError);
    expect(() => blockGroups(4, 4, 0)).toThrow(RangeError);
    expect(() => blockGroups(4, 4, 1.5)).toThrow(RangeError);
  });

  it('cuts a SLIC grouping with dense ids, every pixel in a group, and about the number asked for', () => {
    const fx = FIXTURES.noise120;
    const rect: Rect = { x: 0, y: 0, width: SIZE, height: SIZE };
    for (const count of [4, 16, 64, 144]) {
      const { groupOf, groupCount } = slicGroups(fx.image, rect, { count });
      expect(groupOf.length).toBe(SIZE * SIZE);
      const used = new Set(groupOf);
      expect(used.size).toBe(groupCount);
      expect(Math.min(...groupOf)).toBe(0);
      expect(Math.max(...groupOf)).toBe(groupCount - 1);
      const step = Math.max(1, Math.round(Math.sqrt((SIZE * SIZE) / count)));
      expect(groupCount).toBeLessThanOrEqual(Math.ceil(SIZE / step) ** 2);
      expect(groupCount).toBeGreaterThan(count / 4);
    }
  });

  it('is deterministic, and reads only the window', () => {
    const fx = FIXTURES.noise120;
    const rect: Rect = { x: 10, y: 8, width: 20, height: 24 };
    const first = slicGroups(fx.image, rect, { count: 20 });
    expect([...slicGroups(fx.image, rect, { count: 20 }).groupOf]).toEqual([...first.groupOf]);
    const cropped = new Uint8ClampedArray(20 * 24 * 4);
    for (let y = 0; y < 24; y += 1) {
      for (let x = 0; x < 20; x += 1) {
        for (let c = 0; c < 4; c += 1) cropped[(y * 20 + x) * 4 + c] = fx.image.data[((y + 8) * SIZE + x + 10) * 4 + c];
      }
    }
    const alone = slicGroups(
      { width: 20, height: 24, data: cropped },
      { x: 0, y: 0, width: 20, height: 24 },
      { count: 20 }
    );
    expect([...alone.groupOf]).toEqual([...first.groupOf]);
    expect(alone.groupCount).toBe(first.groupCount);
  });

  it('keeps one flat colour in squares and follows a colour edge', () => {
    const flat: ImageRgba = { width: 16, height: 16, data: new Uint8ClampedArray(16 * 16 * 4).fill(128) };
    const squares = slicGroups(flat, { x: 0, y: 0, width: 16, height: 16 }, { count: 16 });
    expect(squares.groupCount).toBe(16);
    // Every group is a full rectangle: its pixel count is the area of its bounding box.
    const boxes = new Map<number, { x0: number; x1: number; y0: number; y1: number; count: number }>();
    for (let y = 0; y < 16; y += 1) {
      for (let x = 0; x < 16; x += 1) {
        const g = squares.groupOf[y * 16 + x];
        const box = boxes.get(g) ?? { x0: x, x1: x, y0: y, y1: y, count: 0 };
        box.x0 = Math.min(box.x0, x);
        box.x1 = Math.max(box.x1, x);
        box.y0 = Math.min(box.y0, y);
        box.y1 = Math.max(box.y1, y);
        box.count += 1;
        boxes.set(g, box);
      }
    }
    expect(boxes.size).toBe(16);
    for (const box of boxes.values()) expect(box.count).toBe((box.x1 - box.x0 + 1) * (box.y1 - box.y0 + 1));
    // A vertical colour step at x = 5 is not at a grid line of 4 x 4 blocks, but SLIC groups do not straddle it.
    const split = fixture(
      'split',
      (x) => (x < 5 ? OBJECT : BACKGROUND),
      (x) => x < 5,
      []
    );
    const groups = slicGroups(split.image, { x: 0, y: 0, width: SIZE, height: SIZE }, { count: 144 });
    expect(purity(groups.groupOf, split.truth)).toBe(1);
    expect(purity(blockGroups(SIZE, SIZE, 4).groupOf, split.truth)).toBeLessThan(1);
  });

  it('keeps a one pixel line apart from its background where blocks cannot', () => {
    const fx = FIXTURES.thin;
    const rect: Rect = { x: 0, y: 0, width: SIZE, height: SIZE };
    expect(purity(slicGroups(fx.image, rect, { count: 144 }).groupOf, fx.truth)).toBe(1);
    expect(purity(blockGroups(SIZE, SIZE, 4).groupOf, fx.truth)).toBeLessThan(0.99);
    // The line is 19 pixels long: blocks of 2 and of 4 lose it, SLIC keeps it.
    expect(purity(slicGroups(fx.image, rect, { count: 36 }).groupOf, fx.truth)).toBe(1);
  });

  it('with no iterations is the grid assignment, and with compactness 0 it follows colour alone', () => {
    const fx = FIXTURES.gradient;
    const rect: Rect = { x: 0, y: 0, width: SIZE, height: SIZE };
    const grid = slicGroups(fx.image, rect, { count: 36, iterations: 0, compactness: 10 });
    expect(grid.groupCount).toBeLessThanOrEqual(36);
    const loose = slicGroups(fx.image, rect, { count: 36, compactness: 0 });
    expect(loose.groupCount).toBeGreaterThan(0);
    const tight = slicGroups(fx.image, rect, { count: 36, compactness: 200 });
    // Large compactness makes groups square: no group is spread further than twice the step.
    const spread = new Map<number, { x0: number; x1: number; y0: number; y1: number }>();
    for (let y = 0; y < SIZE; y += 1) {
      for (let x = 0; x < SIZE; x += 1) {
        const g = tight.groupOf[y * SIZE + x];
        const box = spread.get(g) ?? { x0: x, x1: x, y0: y, y1: y };
        box.x0 = Math.min(box.x0, x);
        box.x1 = Math.max(box.x1, x);
        box.y0 = Math.min(box.y0, y);
        box.y1 = Math.max(box.y1, y);
        spread.set(g, box);
      }
    }
    const step = Math.round(Math.sqrt((SIZE * SIZE) / 36));
    for (const box of spread.values()) {
      expect(box.x1 - box.x0).toBeLessThanOrEqual(2 * step);
      expect(box.y1 - box.y0).toBeLessThanOrEqual(2 * step);
    }
  });

  it('refuses options that make no sense', () => {
    const fx = FIXTURES.disc;
    const rect: Rect = { x: 0, y: 0, width: SIZE, height: SIZE };
    expect(() => slicGroups(fx.image, rect, { count: 0 })).toThrow(RangeError);
    expect(() => slicGroups(fx.image, rect, { count: 2.5 })).toThrow(RangeError);
    expect(() => slicGroups(fx.image, rect, { count: 9, compactness: -1 })).toThrow(RangeError);
    expect(() => slicGroups(fx.image, rect, { count: 9, compactness: 1.5 })).toThrow(RangeError);
    expect(() => slicGroups(fx.image, rect, { count: 9, iterations: -1 })).toThrow(RangeError);
    expect(() => slicGroups(fx.image, rect, { count: 9, iterations: 1.5 })).toThrow(RangeError);
    expect(() => slicGroups(fx.image, { ...rect, width: 0 }, { count: 9 })).toThrow(RangeError);
    expect(() => slicGroups({ width: 0, height: 0, data: [] }, rect, { count: 9 })).toThrow(RangeError);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Window, connectivity, key
// ---------------------------------------------------------------------------------------------------------------

describe('the window and the connected part', () => {
  const size = { width: 20, height: 10 };

  it('pads the bounding box of the seeds and clips it to the image', () => {
    expect(planSelectionWindow(size, [{ x: 5, y: 4 }], 2)).toEqual({ x: 3, y: 2, width: 5, height: 5 });
    expect(
      planSelectionWindow(
        size,
        [
          { x: 5, y: 4 },
          { x: 9.9, y: 6.1 },
        ],
        0
      )
    ).toEqual({ x: 5, y: 4, width: 5, height: 3 });
    expect(planSelectionWindow(size, [{ x: 1, y: 1 }], 5)).toEqual({ x: 0, y: 0, width: 7, height: 7 });
    expect(planSelectionWindow(size, [{ x: 18, y: 8 }], 5)).toEqual({ x: 13, y: 3, width: 7, height: 7 });
    expect(planSelectionWindow(size, [{ x: 10, y: 5 }], 100)).toEqual({ x: 0, y: 0, width: 20, height: 10 });
  });

  it('ignores seeds outside the image or not finite, and says when none is left', () => {
    expect(planSelectionWindow(size, [], 3)).toBeNull();
    expect(planSelectionWindow(size, [{ x: -0.5, y: 2 }], 3)).toBeNull();
    expect(planSelectionWindow(size, [{ x: 20, y: 2 }], 3)).toBeNull();
    expect(planSelectionWindow(size, [{ x: 2, y: 10 }], 3)).toBeNull();
    expect(
      planSelectionWindow(
        size,
        [
          { x: Number.NaN, y: 2 },
          { x: 2, y: Number.POSITIVE_INFINITY },
        ],
        3
      )
    ).toBeNull();
    expect(planSelectionWindow(size, [{ x: 19.9, y: 9.9 }], 0)).toEqual({ x: 19, y: 9, width: 1, height: 1 });
    expect(
      planSelectionWindow(
        size,
        [
          { x: 0, y: 0 },
          { x: -3, y: -3 },
          { x: 40, y: 40 },
        ],
        1
      )
    ).toEqual({
      x: 0,
      y: 0,
      width: 2,
      height: 2,
    });
  });

  it('refuses a margin that is not a whole number of pixels', () => {
    expect(() => planSelectionWindow(size, [{ x: 1, y: 1 }], -1)).toThrow(RangeError);
    expect(() => planSelectionWindow(size, [{ x: 1, y: 1 }], 1.5)).toThrow(RangeError);
    expect(() => planSelectionWindow(size, [{ x: 1, y: 1 }], Number.NaN)).toThrow(RangeError);
  });

  it('keeps what is 4-connected to a seed, not what touches it at a corner', () => {
    // 4 x 3:  1 1 0 0 / 0 1 0 1 / 0 0 1 1 . Seed at 0: the first three connect; the one at (3, 1) and (2, 2)-(3, 2) do not.
    const labels = Uint8Array.from([1, 1, 0, 0, 0, 1, 0, 1, 0, 0, 1, 1]);
    const kept = keepConnected(labels, 4, 3, [0]);
    expect([...kept.kept]).toEqual([1, 1, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0]);
    expect(kept.keptCount).toBe(3);
    // A second seed picks up the other part.
    const both = keepConnected(labels, 4, 3, [0, 11]);
    expect([...both.kept]).toEqual([1, 1, 0, 0, 0, 1, 0, 1, 0, 0, 1, 1]);
    expect(both.keptCount).toBe(6);
  });

  it('goes up, down, left and right but does not wrap around a row', () => {
    const labels = Uint8Array.from([0, 0, 1, 1, 0, 0]);
    // 3 x 2: seed at index 2 (end of row 0); index 3 is the start of row 1 and must not join.
    expect(keepConnected(labels, 3, 2, [2]).keptCount).toBe(1);
    const column = Uint8Array.from([1, 1, 1, 1]);
    expect(keepConnected(column, 1, 4, [0]).keptCount).toBe(4);
    expect(keepConnected(column, 1, 4, [3]).keptCount).toBe(4);
    const row = Uint8Array.from([1, 1, 1, 1]);
    expect(keepConnected(row, 4, 1, [1]).keptCount).toBe(4);
    expect(keepConnected(Uint8Array.from([1, 0, 1, 1, 1, 1, 0, 1, 1]), 3, 3, [8]).keptCount).toBe(7);
  });

  it('refuses labels that are not as many as the size says', () => {
    expect(() => keepConnected(new Uint8Array(5), 2, 3, [0])).toThrow(RangeError);
    expect(() => keepConnected(new Uint8Array(7), 2, 3, [0])).toThrow(RangeError);
    expect(() => keepConnected(new Uint8Array(6), 2.5, 3, [0])).toThrow(RangeError);
    expect(() => keepConnected(new Uint8Array(6), 0, 3, [0])).toThrow(RangeError);
    // An empty label array agrees with a width or a height of 0, which is still not a window.
    expect(() => keepConnected(new Uint8Array(0), 0, 3, [])).toThrow(RangeError);
    expect(() => keepConnected(new Uint8Array(0), 3, 0, [])).toThrow(RangeError);
    expect(keepConnected(new Uint8Array(6), 2, 3, [0]).keptCount).toBe(0);
  });

  it('starts only from pixels that are labelled foreground, once', () => {
    const labels = Uint8Array.from([1, 0, 0, 1]);
    expect(keepConnected(labels, 2, 2, [1]).keptCount).toBe(0);
    expect(keepConnected(labels, 2, 2, [0, 0, 0]).keptCount).toBe(1);
    expect(keepConnected(labels, 2, 2, []).keptCount).toBe(0);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The generator
// ---------------------------------------------------------------------------------------------------------------

function regionOf(result: ReturnType<typeof selectRegion>): GraphCutRegion {
  if (result.kind !== 'region') throw new Error(`expected a region, got ${result.kind}`);
  return result;
}

describe('the generator', () => {
  const disc = FIXTURES.disc;
  const request = (extra: Partial<GraphCutRequest> = {}): GraphCutRequest => ({
    revision: 1,
    seeds: disc.seeds,
    tolerance: 8,
    margin: 100,
    ...extra,
  });

  it('selects a disc exactly, keeping every seed', () => {
    const result = regionOf(selectRegion(disc.image, request()));
    expect(result.window).toEqual({ x: 0, y: 0, width: SIZE, height: SIZE });
    expect([...result.mask]).toEqual([...disc.truth]);
    expect(result.selectedCount).toBe(disc.truth.reduce((a, b) => a + b, 0));
    expect(result.disconnectedCount).toBe(0);
    for (const seed of disc.seeds) expect(result.mask[seed.y * SIZE + seed.x]).toBe(1);
    expect(result.energy).toBeGreaterThan(0);
    expect(result.nodeCount).toBe(SIZE * SIZE);
    expect(result.clipped).toEqual({ left: false, top: false, right: false, bottom: false });
  });

  it('drops a same-coloured blob that no seed reaches, and counts it', () => {
    const twin = fixture(
      'twin',
      (x, y) => (inDisc(14, 24, 8)(x, y) || inDisc(36, 24, 6)(x, y) ? OBJECT : BACKGROUND),
      inDisc(14, 24, 8),
      [{ x: 14, y: 24 }]
    );
    const result = regionOf(selectRegion(twin.image, { revision: 1, seeds: twin.seeds, tolerance: 8, margin: 100 }));
    expect([...result.mask]).toEqual([...twin.truth]);
    let blob = 0;
    for (let y = 0; y < SIZE; y += 1) for (let x = 0; x < SIZE; x += 1) if (inDisc(36, 24, 6)(x, y)) blob += 1;
    expect(result.disconnectedCount).toBe(blob);
  });

  it('is the same whatever the order of the seeds, and the same twice', () => {
    const fx = FIXTURES.noise120;
    const forward = regionOf(selectRegion(fx.image, { revision: 1, seeds: fx.seeds, tolerance: 8, margin: 100 }));
    const reversed = regionOf(
      selectRegion(fx.image, { revision: 1, seeds: fx.seeds.slice().reverse(), tolerance: 8, margin: 100 })
    );
    const again = regionOf(selectRegion(fx.image, { revision: 1, seeds: fx.seeds, tolerance: 8, margin: 100 }));
    expect([...reversed.mask]).toEqual([...forward.mask]);
    expect([...again.mask]).toEqual([...forward.mask]);
    expect(reversed.energy).toBe(forward.energy);
  });

  it('uses background seeds when given them', () => {
    // The same colour inside and outside: only the background seed tells them apart, through the links.
    const flat = fixture(
      'flat',
      () => OBJECT,
      () => false,
      []
    );
    const result = regionOf(
      selectRegion(flat.image, {
        revision: 1,
        seeds: [{ x: 5, y: 24 }],
        backgroundSeeds: [{ x: 42, y: 24 }],
        tolerance: 8,
        margin: 100,
      })
    );
    expect(result.mask[24 * SIZE + 5]).toBe(1);
    expect(result.mask[24 * SIZE + 42]).toBe(0);
  });

  it('says there is nothing to do when no seed is in the image', () => {
    expect(selectRegion(disc.image, request({ seeds: [] }))).toEqual({ kind: 'empty', reason: 'no-seed-in-image' });
    expect(
      selectRegion(
        disc.image,
        request({
          seeds: [
            { x: -1, y: -1 },
            { x: 99, y: 3 },
            { x: Number.NaN, y: 1 },
          ],
        })
      )
    ).toEqual({
      kind: 'empty',
      reason: 'no-seed-in-image',
    });
  });

  it('falls back to the flood fill, and says why, when the window or the memory is too much', () => {
    const area = regionOf(selectRegion(disc.image, request({ maxArea: SIZE * SIZE })));
    expect(area.selectedCount).toBeGreaterThan(0);
    const big = selectRegion(disc.image, request({ maxArea: SIZE * SIZE - 1 }));
    expect(big).toEqual({
      kind: 'fallback',
      reason: 'window-too-large',
      window: { x: 0, y: 0, width: SIZE, height: SIZE },
    });
    const links = 4 * SIZE * SIZE;
    const need = problemWorkspaceBytes(SIZE * SIZE, links);
    expect(selectRegion(disc.image, request({ maxBytes: need })).kind).toBe('region');
    expect(selectRegion(disc.image, request({ maxBytes: need - 1 }))).toEqual({
      kind: 'fallback',
      reason: 'over-memory-budget',
      window: { x: 0, y: 0, width: SIZE, height: SIZE },
    });
    const four = problemWorkspaceBytes(SIZE * SIZE, 2 * SIZE * SIZE);
    expect(selectRegion(disc.image, request({ neighbourhood: 4, maxBytes: four })).kind).toBe('region');
    expect(selectRegion(disc.image, request({ neighbourhood: 4, maxBytes: four - 1 })).kind).toBe('fallback');
    // The area check comes before the memory check.
    expect(selectRegion(disc.image, request({ maxArea: 10, maxBytes: 0 }))).toMatchObject({
      reason: 'window-too-large',
    });
  });

  it('reports a side as clipped only when the selection reaches a window edge that is inside the image', () => {
    const { image: red, data: redData } = paintable(60, 60);
    for (let k = 0; k < 60 * 60; k += 1) redData.set(OBJECT, k * 4);
    const small = regionOf(selectRegion(red, { revision: 1, seeds: [{ x: 30, y: 30 }], tolerance: 8, margin: 5 }));
    expect(small.window).toEqual({ x: 25, y: 25, width: 11, height: 11 });
    expect(small.selectedCount).toBe(121);
    expect(small.clipped).toEqual({ left: true, top: true, right: true, bottom: true });
    const edge = regionOf(selectRegion(red, { revision: 1, seeds: [{ x: 2, y: 2 }], tolerance: 8, margin: 5 }));
    expect(edge.window).toEqual({ x: 0, y: 0, width: 8, height: 8 });
    expect(edge.clipped).toEqual({ left: false, top: false, right: true, bottom: true });
    const far = regionOf(selectRegion(red, { revision: 1, seeds: [{ x: 57, y: 3 }], tolerance: 8, margin: 5 }));
    expect(far.clipped).toEqual({ left: true, top: false, right: false, bottom: true });
    const whole = regionOf(selectRegion(red, { revision: 1, seeds: [{ x: 30, y: 30 }], tolerance: 8, margin: 100 }));
    expect(whole.clipped).toEqual({ left: false, top: false, right: false, bottom: false });
    expect(whole.selectedCount).toBe(3600);
  });

  it('refuses a request that cannot be read', () => {
    const bad = (extra: Partial<GraphCutRequest>) => () => new GraphCutJob(disc.image, request(extra));
    expect(bad({ revision: Number.NaN })).toThrow(RangeError);
    expect(bad({ revision: Number.POSITIVE_INFINITY })).toThrow(RangeError);
    expect(bad({ maxArea: 0 })).toThrow(RangeError);
    expect(bad({ maxArea: 2.5 })).toThrow(RangeError);
    expect(bad({ maxArea: 2 ** 25 })).toThrow(RangeError);
    expect(bad({ maxBytes: -1 })).toThrow(RangeError);
    expect(bad({ maxBytes: Number.NaN })).toThrow(RangeError);
    expect(bad({ margin: -1 })).toThrow(RangeError);
    expect(bad({ margin: 1.5 })).toThrow(RangeError);
    expect(bad({ smoothness: 0 })).toThrow(RangeError);
    expect(bad({ neighbourhood: 5 as 4 })).toThrow(RangeError);
    expect(bad({ maxBytes: 0, maxArea: 1 })).not.toThrow();
    expect(() => new GraphCutJob({ width: 0, height: 1, data: [] }, request())).toThrow(RangeError);
  });
});

describe('coarsening', () => {
  it('with blocks of one pixel is the pixel problem, and never beats it otherwise', () => {
    for (const name of ['gradient', 'hole', 'noise120']) {
      const fx = FIXTURES[name];
      const base = { revision: 1, seeds: fx.seeds, tolerance: 8, margin: 100 };
      const fine = regionOf(selectRegion(fx.image, base));
      const one = regionOf(selectRegion(fx.image, { ...base, coarsening: { kind: 'blocks', size: 1 } }));
      expect([...one.mask]).toEqual([...fine.mask]);
      expect(one.energy).toBe(fine.energy);
      for (const coarsening of [
        { kind: 'blocks', size: 2 },
        { kind: 'blocks', size: 4 },
        { kind: 'slic', count: 64 },
        { kind: 'slic', count: 144 },
      ] as const) {
        const coarse = regionOf(selectRegion(fx.image, { ...base, coarsening }));
        expect(coarse.energy).toBeGreaterThanOrEqual(fine.energy);
        expect(coarse.nodeCount).toBeLessThan(fine.nodeCount);
        for (const seed of fx.seeds) expect(coarse.mask[seed.y * SIZE + seed.x]).toBe(1);
      }
    }
  });

  it('has the energy of its mask under the pixel cost model, before the connected part is taken', () => {
    const fx = FIXTURES.noise120;
    const base = { revision: 1, seeds: fx.seeds, tolerance: 8, margin: 100 };
    const built = buildSelectionProblem(fx.image, { x: 0, y: 0, width: SIZE, height: SIZE }, fx.seeds, [], {
      tolerance: 8,
    });
    const grouping = blockGroups(SIZE, SIZE, 3);
    const contraction = contractProblem(built.problem, grouping.groupOf, grouping.groupCount);
    const coarse = solveProblem(contraction.problem);
    const region = regionOf(selectRegion(fx.image, { ...base, coarsening: { kind: 'blocks', size: 3 } }));
    expect(region.energy).toBe(coarse.energy);
    expect(energyOf(built.problem, expandLabels(contraction, coarse.labels)).energy).toBe(coarse.energy);
  });
});

describe('the job', () => {
  const fx = FIXTURES.noise120;
  const base: GraphCutRequest = { revision: 7, seeds: fx.seeds, tolerance: 8, margin: 100 };

  it('has a key that changes with every field of the request, and not otherwise', () => {
    const key = graphCutKey(base);
    expect(graphCutKey({ ...base })).toBe(key);
    expect(key.startsWith(COST_MODEL)).toBe(true);
    const variants: Array<Partial<GraphCutRequest>> = [
      { revision: 8 },
      { tolerance: 9 },
      { smoothness: 300 },
      { unaryScale: 900 },
      { neighbourhood: 4 },
      { margin: 99 },
      { maxArea: 10_000 },
      { maxBytes: 10_000_000 },
      { coarsening: { kind: 'blocks', size: 2 } },
      { coarsening: { kind: 'blocks', size: 3 } },
      { coarsening: { kind: 'slic', count: 30 } },
      { coarsening: { kind: 'slic', count: 31 } },
      { coarsening: { kind: 'slic', count: 30, compactness: 5 } },
      { seeds: [...fx.seeds, { x: 1, y: 1 }] },
      { seeds: fx.seeds.slice(1) },
      { backgroundSeeds: [{ x: 1, y: 1 }] },
    ];
    const keys = new Set([key]);
    for (const variant of variants) keys.add(graphCutKey({ ...base, ...variant }));
    expect(keys.size).toBe(variants.length + 1);
    expect(graphCutKey({ ...base, backgroundSeeds: [] })).toBe(key);
    expect(
      graphCutKey({
        revision: 1,
        seeds: [
          { x: 1, y: 2 },
          { x: 3, y: 4 },
        ],
      })
    ).not.toBe(graphCutKey({ revision: 1, seeds: [{ x: 1, y: 2 }], backgroundSeeds: [{ x: 3, y: 4 }] }));
    expect(
      graphCutKey({
        revision: 1,
        seeds: [
          { x: 1, y: 2 },
          { x: 3, y: 4 },
        ],
      })
    ).not.toBe(
      graphCutKey({
        revision: 1,
        seeds: [
          { x: 1, y: 23 },
          { x: 4, y: 4 },
        ],
      })
    );
  });

  it('publishes for its own key once it has run to the end, and only then', () => {
    const job = new GraphCutJob(fx.image, base);
    expect(job.done).toBe(false);
    expect(job.finish(job.key)).toBeNull();
    let calls = 0;
    while (!job.step(2000)) calls += 1;
    expect(calls).toBeGreaterThan(0);
    expect(job.done).toBe(true);
    expect(job.finish('another key')).toBeNull();
    expect(job.finish(graphCutKey({ ...base, revision: 8 }))).toBeNull();
    const result = job.finish(job.key);
    expect(result).not.toBeNull();
    expect(result!.kind).toBe('region');
    expect(job.finish(job.key)).toEqual(result);
    expect(job.key).toBe(graphCutKey(base));
  });

  it('gives the same result whatever the step size', () => {
    const whole = regionOf(selectRegion(fx.image, base));
    for (const budget of [1, 50, 5000]) {
      const job = new GraphCutJob(fx.image, base);
      while (!job.step(budget)) {
        /* keep going */
      }
      const result = regionOf(job.finish(job.key)!);
      expect([...result.mask]).toEqual([...whole.mask]);
      expect(result.energy).toBe(whole.energy);
    }
  });

  it('publishes nothing once cancelled, and stays stopped', () => {
    const job = new GraphCutJob(fx.image, base);
    job.step(100);
    job.cancel();
    expect(job.cancelled).toBe(true);
    expect(job.step(1_000_000)).toBe(false);
    expect(job.done).toBe(false);
    expect(job.finish(job.key)).toBeNull();
    const early = new GraphCutJob(fx.image, { ...base, seeds: [] });
    expect(early.done).toBe(true);
    early.cancel();
    expect(early.step(10)).toBe(false);
    expect(early.finish(early.key)).toBeNull();
  });

  it('is done at once when there is nothing to solve, and publishes that', () => {
    const empty = new GraphCutJob(fx.image, { ...base, seeds: [] });
    expect(empty.done).toBe(true);
    expect(empty.cancelled).toBe(false);
    expect(empty.step(1)).toBe(true);
    expect(empty.finish(empty.key)).toEqual({ kind: 'empty', reason: 'no-seed-in-image' });
    expect(empty.finish('x')).toBeNull();
    const refused = new GraphCutJob(fx.image, { ...base, maxArea: 5 });
    expect(refused.done).toBe(true);
    expect(refused.finish(refused.key)).toMatchObject({ kind: 'fallback', reason: 'window-too-large' });
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Against the legacy flood fill
// ---------------------------------------------------------------------------------------------------------------

describe('against the legacy flood fill', () => {
  /*
   * The flood fill is the legacy generator: every seed grows a 4-connected region of colours within the tolerance of
   * that seed's colour, and the regions are united. Each method gets its own best tolerance on each fixture, since
   * one slider position means different things to a hard threshold and to a soft one. These are synthetic images
   * with a known answer; they do not show that the graph cut is better on photographs.
   */
  function compare(name: string) {
    const fx = FIXTURES[name];
    const flood = best((t) => iou(floodUnion(fx, t), fx.truth), FLOOD_TOLERANCES);
    const cut = best((t) => iou(graphCutMask(fx, t), fx.truth), GRAPH_TOLERANCES);
    return { flood, cut, fx };
  }

  it('ties on clean shapes: a disc, a square with a hole, and a one pixel arm', () => {
    for (const name of ['disc', 'hole', 'thin']) {
      const { flood, cut } = compare(name);
      expect(flood.value).toBe(1);
      expect(cut.value).toBe(1);
    }
  });

  it('keeps the arm of a thin structure with the object, as the flood fill does', () => {
    const fx = FIXTURES.thin;
    const mask = graphCutMask(fx, 8);
    for (let x = 26; x < 45; x += 1) expect(mask[24 * SIZE + x]).toBe(1);
    expect(iou(mask, fx.truth)).toBe(1);
  });

  it('keeps a hole open', () => {
    const fx = FIXTURES.hole;
    const mask = graphCutMask(fx, 8);
    for (let y = 19; y < 29; y += 1) for (let x = 19; x < 29; x += 1) expect(mask[y * SIZE + x]).toBe(0);
    expect(iou(mask, fx.truth)).toBe(1);
  });

  it('follows a shaded object as well as the flood fill, given a stroke across the shading', () => {
    const { flood, cut } = compare('gradient');
    expect(flood.value).toBe(1);
    expect(cut.value).toBe(1);
  });

  it('beats the flood fill at its own best on noisy images', () => {
    const noise = compare('noise200');
    expect(noise.cut.value).toBeGreaterThan(0.99);
    expect(noise.flood.value).toBeLessThan(0.9);
    const weak = compare('weakNoise100');
    expect(weak.cut.value).toBeGreaterThan(weak.flood.value + 0.05);
    const mild = compare('noise120');
    expect(mild.cut.value).toBeGreaterThanOrEqual(mild.flood.value);
  });

  it('is less sensitive to noise at a fixed slider position', () => {
    const fx = FIXTURES.noise120;
    expect(iou(graphCutMask(fx, 8), fx.truth)).toBeGreaterThan(0.99);
    expect(iou(floodUnion(fx, 8), fx.truth)).toBeLessThan(0.9);
  });

  it('leaks into a background that is nearer than the slider allows, as the flood fill does', () => {
    // At the default slider position (32) the background of the shaded disc is inside the tolerance of its colours.
    const fx = FIXTURES.gradient;
    expect(iou(floodUnion(fx, 32), fx.truth)).toBeLessThan(0.4);
    expect(iou(graphCutMask(fx, 32), fx.truth)).toBeLessThan(0.4);
  });

  /** The best score over the slider positions near the fine optimum, with a coarsening. */
  function coarseBest(name: string, coarsening: GraphCutRequest['coarsening']): number {
    const fx = FIXTURES[name];
    const centre = best((t) => iou(graphCutMask(fx, t), fx.truth), GRAPH_TOLERANCES).tolerance;
    const around = [-6, -4, -2, 0, 2, 4, 6].map((d) => Math.max(0, centre + d));
    return best((t) => iou(graphCutMask(fx, t, { coarsening }), fx.truth), around).value;
  }

  it('loses thin structure under coarse blocks, and keeps it under SLIC groups', () => {
    expect(coarseBest('thin', { kind: 'blocks', size: 2 })).toBeLessThan(1);
    expect(coarseBest('thin', { kind: 'blocks', size: 4 })).toBeLessThan(0.7);
    expect(coarseBest('thin', { kind: 'blocks', size: 8 })).toBeLessThan(0.7);
    expect(coarseBest('thin', { kind: 'slic', count: 144 })).toBe(1);
    expect(coarseBest('thin', { kind: 'slic', count: 36 })).toBe(1);
  });

  it('loses shape under blocks on a noisy image, more with larger blocks, and less under SLIC groups', () => {
    const two = coarseBest('noise200', { kind: 'blocks', size: 2 });
    const four = coarseBest('noise200', { kind: 'blocks', size: 4 });
    const eight = coarseBest('noise200', { kind: 'blocks', size: 8 });
    expect(two).toBeGreaterThan(four);
    expect(four).toBeGreaterThan(eight);
    expect(four).toBeLessThan(0.9);
    expect(coarseBest('noise200', { kind: 'slic', count: 144 })).toBeGreaterThan(0.9);
    expect(coarseBest('noise200', { kind: 'slic', count: 36 })).toBeGreaterThan(0.9);
    expect(coarseBest('noise120', { kind: 'slic', count: 144 })).toBe(1);
  });

  it('can still lose the object under SLIC groups when the contrast is weak and the noise is strong', () => {
    // The fine optimum is 0.907; groups of such pixels mix both sides, and the coarse cut cannot separate them.
    expect(coarseBest('weakNoise100', { kind: 'slic', count: 144 })).toBeLessThan(0.5);
    expect(coarseBest('weakNoise100', { kind: 'slic', count: 36 })).toBeLessThan(0.5);
  });
});

describe('certificates on image-sized problems', () => {
  it('has a feasible flow whose value equals a cut, which proves it maximum', () => {
    for (const name of Object.keys(FIXTURES)) {
      const fx = FIXTURES[name];
      for (const neighbourhood of [4, 8] as const) {
        const built = buildSelectionProblem(fx.image, { x: 0, y: 0, width: SIZE, height: SIZE }, fx.seeds, [], {
          tolerance: 10,
          neighbourhood,
        });
        const solver = new GraphCutSolver(built.problem);
        const value = solver.run();
        solver.flow.verify();
        expect(cutCapacity(solver.flow.network, solver.flow.sourceSide('minimal'))).toBe(value);
        expect(cutCapacity(solver.flow.network, solver.flow.sourceSide('maximal'))).toBe(value);
        expect(energyOf(built.problem, solver.labels('minimal')).energy).toBe(value);
        expect(energyOf(built.problem, solver.labels('maximal')).energy).toBe(value);
        expect(value).toBeLessThan(HARD_CAPACITY);
      }
    }
  });

  it('gives the same flow value when the seeds are added one at a time with the flow kept', () => {
    const fx = FIXTURES.noise200;
    const built = buildSelectionProblem(fx.image, { x: 0, y: 0, width: SIZE, height: SIZE }, fx.seeds, [], {
      tolerance: 16,
    });
    const first = built.foregroundPixels[0];
    const withOne: GraphProblem = { ...built.problem, seeds: new Uint8Array(SIZE * SIZE) };
    withOne.seeds[first] = SEED_FOREGROUND;
    const warm = new GraphCutSolver(withOne);
    warm.run();
    for (const pixel of built.foregroundPixels) {
      warm.setSeed(pixel, SEED_FOREGROUND);
      warm.run();
    }
    const cold = new GraphCutSolver(built.problem);
    expect(warm.flow.value()).toBe(cold.run());
    expect([...warm.labels()]).toEqual([...cold.labels()]);
    // And taking them away again, one by one, ends where it began.
    for (const pixel of built.foregroundPixels) {
      if (pixel !== first) warm.setSeed(pixel, SEED_NONE);
      warm.run();
    }
    const single = new GraphCutSolver(withOne);
    expect(warm.flow.value()).toBe(single.run());
    expect([...warm.labels()]).toEqual([...single.labels()]);
    warm.flow.verify();
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Cut length
// ---------------------------------------------------------------------------------------------------------------

describe('cut length', () => {
  /*
   * A cut should cost about the length of the line it follows, whatever the direction. Fix the seeds on both sides
   * of a line through the middle of a flat grid, leave a free band between them, and compare the minimum cut with
   * the length of the line inside the grid.
   */
  function costPerLength(neighbourhood: 4 | 8, angleDegrees: number): number {
    const n = 61;
    const flat: ImageRgba = { width: n, height: n, data: new Uint8ClampedArray(n * n * 4).fill(255) };
    const built = buildSelectionProblem(flat, { x: 0, y: 0, width: n, height: n }, [{ x: 0, y: 0 }], [], {
      neighbourhood,
      smoothness: 1000,
    });
    const problem: GraphProblem = {
      ...built.problem,
      costBackground: new Int32Array(n * n),
      costForeground: new Int32Array(n * n),
      seeds: new Uint8Array(n * n),
    };
    const theta = (angleDegrees * Math.PI) / 180;
    const centre = (n - 1) / 2;
    for (let y = 0; y < n; y += 1) {
      for (let x = 0; x < n; x += 1) {
        // Signed distance from the line through the centre at this angle.
        const d = (x - centre) * -Math.sin(theta) + (y - centre) * Math.cos(theta);
        if (d > 2) problem.seeds[y * n + x] = SEED_FOREGROUND;
        else if (d < -2) problem.seeds[y * n + x] = SEED_BACKGROUND;
      }
    }
    const solution = solveProblem(problem);
    const length = n / Math.max(Math.abs(Math.cos(theta)), Math.abs(Math.sin(theta)));
    return solution.energy / length;
  }

  it('costs about the same per unit length in every direction with eight neighbours, and not with four', () => {
    const angles = [0, 15, 30, 45, 60, 75, 90];
    const eight = angles.map((a) => costPerLength(8, a));
    const four = angles.map((a) => costPerLength(4, a));
    const spread = (values: number[]) => Math.max(...values) / Math.min(...values);
    expect(spread(eight)).toBeLessThan(1.15);
    expect(spread(four)).toBeGreaterThan(1.3);
    expect(spread(eight)).toBeLessThan(spread(four));
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Limits and corners, found by mutating the module
// ---------------------------------------------------------------------------------------------------------------

describe('limits and corners of contraction', () => {
  const four = (): GraphProblem => ({
    nodeCount: 4,
    costBackground: new Int32Array(4),
    costForeground: new Int32Array(4),
    seeds: new Uint8Array(4),
    linkA: new Int32Array(0),
    linkB: new Int32Array(0),
    linkWeight: new Int32Array(0),
  });

  it('checks the group of the first node and of the last, and that the count is a whole number', () => {
    expect(() => contractProblem(four(), [-1, 0, 0, 0], 2)).toThrow(RangeError);
    expect(() => contractProblem(four(), [2, 0, 0, 0], 2)).toThrow(RangeError);
    expect(() => contractProblem(four(), [0, 0, 0, 2], 2)).toThrow(RangeError);
    expect(() => contractProblem(four(), [0, 0, 0, 1], 1.5)).toThrow(RangeError);
    expect(() => contractProblem(four(), [0, 0, 0, 0], 0)).toThrow(RangeError);
    expect(() => contractProblem(four(), [0, 0, 0, 0], Number.NaN)).toThrow(RangeError);
    expect(() => contractProblem(four(), [0, 0, 0, 1], 2)).not.toThrow();
  });

  it('lists the links of the contracted problem in order of their ends', () => {
    const problem: GraphProblem = {
      ...four(),
      linkA: Int32Array.from([2, 3, 1, 0]),
      linkB: Int32Array.from([3, 1, 0, 2]),
      linkWeight: Int32Array.from([1, 2, 3, 4]),
    };
    const contraction = contractProblem(problem, [0, 1, 2, 3], 4);
    expect([...contraction.problem.linkA]).toEqual([0, 0, 1, 2]);
    expect([...contraction.problem.linkB]).toEqual([1, 2, 3, 3]);
    expect([...contraction.problem.linkWeight]).toEqual([3, 4, 2, 1]);
  });

  it('keeps the sum of a group in 31 bits, one unit short of the limit and no more', () => {
    const half = 2 ** 30;
    const twoNodes = (costBackground: number[], costForeground: number[]): GraphProblem => ({
      nodeCount: 2,
      costBackground: Int32Array.from(costBackground),
      costForeground: Int32Array.from(costForeground),
      seeds: new Uint8Array(2),
      linkA: new Int32Array(0),
      linkB: new Int32Array(0),
      linkWeight: new Int32Array(0),
    });
    expect(contractProblem(twoNodes([half, half - 1], [0, 0]), [0, 0], 1).problem.costBackground[0]).toBe(2 ** 31 - 1);
    expect(contractProblem(twoNodes([0, 0], [half, half - 1]), [0, 0], 1).problem.costForeground[0]).toBe(2 ** 31 - 1);
    expect(() => contractProblem(twoNodes([half, half], [0, 0]), [0, 0], 1)).toThrow(RangeError);
    expect(() => contractProblem(twoNodes([0, 0], [half, half]), [0, 0], 1)).toThrow(RangeError);
    const threeNodes = (first: number, second: number): GraphProblem => ({
      nodeCount: 3,
      costBackground: new Int32Array(3),
      costForeground: new Int32Array(3),
      seeds: new Uint8Array(3),
      linkA: Int32Array.from([0, 1]),
      linkB: Int32Array.from([2, 2]),
      linkWeight: Int32Array.from([first, second]),
    });
    expect(contractProblem(threeNodes(half, half - 1), [0, 0, 1], 2).problem.linkWeight[0]).toBe(2 ** 31 - 1);
    expect(() => contractProblem(threeNodes(half, half), [0, 0, 1], 2)).toThrow(RangeError);
  });
});

/**
 * SLIC written the other way round, so that it shares no loop with the module: for every pixel, look at every centre
 * whose box holds it and keep the nearest, ties to the lower centre; then move every centre to the mean of its pixels.
 */
function slicReference(
  image: ImageRgba,
  window: Rect,
  count: number,
  compactness: number,
  iterations: number
): { groupOf: number[]; groupCount: number } {
  const { width, height } = window;
  const step = Math.max(1, Math.round(Math.sqrt((width * height) / count)));
  const across = Math.ceil(width / step);
  const down = Math.ceil(height / step);
  const pixel = (x: number, y: number) => {
    const at = ((window.y + y) * image.width + window.x + x) * 4;
    return [0, 1, 2, 3].map((c) => image.data[at + c]);
  };
  const centres: Array<{ homeX: number; homeY: number; x: number; y: number; colour: number[] }> = [];
  for (let j = 0; j < down; j += 1) {
    for (let i = 0; i < across; i += 1) {
      const homeX = Math.min(width - 1, i * step + Math.floor(step / 2));
      const homeY = Math.min(height - 1, j * step + Math.floor(step / 2));
      centres.push({ homeX, homeY, x: homeX, y: homeY, colour: pixel(homeX, homeY) });
    }
  }
  const owner = new Array<number>(width * height).fill(-1);
  for (let round = 0; round <= iterations; round += 1) {
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        let nearest = -1;
        let least = Infinity;
        const here = pixel(x, y);
        centres.forEach((centre, k) => {
          if (Math.abs(x - centre.homeX) > step || Math.abs(y - centre.homeY) > step) return;
          let colour = 0;
          for (let c = 0; c < 4; c += 1) colour += (here[c] - centre.colour[c]) ** 2;
          const place = (x - centre.x) ** 2 + (y - centre.y) ** 2;
          const distance = colour * step * step + compactness * compactness * place;
          if (distance < least) {
            least = distance;
            nearest = k;
          }
        });
        owner[y * width + x] = nearest;
      }
    }
    if (round === iterations) break;
    centres.forEach((centre, k) => {
      const mine: number[] = [];
      owner.forEach((o, index) => {
        if (o === k) mine.push(index);
      });
      if (mine.length === 0) return;
      const sum = [0, 0, 0, 0];
      let sx = 0;
      let sy = 0;
      for (const index of mine) {
        const x = index % width;
        const y = (index - x) / width;
        const here = pixel(x, y);
        for (let c = 0; c < 4; c += 1) sum[c] += here[c];
        sx += x;
        sy += y;
      }
      centre.colour = sum.map((v) => Math.floor(v / mine.length));
      centre.x = Math.floor(sx / mine.length);
      centre.y = Math.floor(sy / mine.length);
    });
  }
  const ids = new Map<number, number>();
  for (let k = 0; k < centres.length; k += 1) if (owner.includes(k)) ids.set(k, ids.size);
  return { groupOf: owner.map((o) => ids.get(o)!), groupCount: ids.size };
}

describe('SLIC against a second implementation', () => {
  function randomImage(random: () => number, width: number, height: number): ImageRgba {
    const data = new Uint8ClampedArray(width * height * 4);
    const flat = random() < 0.3;
    for (let k = 0; k < width * height; k += 1) {
      for (let c = 0; c < 4; c += 1) data[k * 4 + c] = flat ? 120 + c : pick(random, 256);
    }
    // A coloured square, so that there is an edge to follow.
    const left = pick(random, width);
    const top = pick(random, height);
    for (let y = top; y < Math.min(height, top + 5); y += 1) {
      for (let x = left; x < Math.min(width, left + 5); x += 1) data.set([240, 30, 30, 250], (y * width + x) * 4);
    }
    return { width, height, data };
  }

  it('makes the same groups on 150 random windows, counts, compactnesses and numbers of rounds', () => {
    const random = lcg(2024);
    for (let trial = 0; trial < 150; trial += 1) {
      const width = 6 + pick(random, 22);
      const height = 6 + pick(random, 22);
      const image = randomImage(random, width + 4, height + 3);
      const window: Rect = { x: pick(random, 5), y: pick(random, 4), width, height };
      const count = 1 + pick(random, 30);
      const compactness = [0, 1, 3, 10, 40][pick(random, 5)];
      const iterations = pick(random, 5);
      const expected = slicReference(image, window, count, compactness, iterations);
      const actual = slicGroups(image, window, { count, compactness, iterations });
      expect(actual.groupCount).toBe(expected.groupCount);
      expect([...actual.groupOf]).toEqual(expected.groupOf);
    }
  });

  it('uses 10 and 4 when it is not told, and honours a zero', () => {
    const random = lcg(77);
    const image = randomImage(random, 24, 20);
    const window: Rect = { x: 0, y: 0, width: 24, height: 20 };
    const defaults = slicGroups(image, window, { count: 12 });
    expect([...defaults.groupOf]).toEqual(slicReference(image, window, 12, 10, 4).groupOf);
    expect([...slicGroups(image, window, { count: 12, iterations: 0 }).groupOf]).toEqual(
      slicReference(image, window, 12, 10, 0).groupOf
    );
    expect([...slicGroups(image, window, { count: 12, compactness: 0 }).groupOf]).toEqual(
      slicReference(image, window, 12, 0, 4).groupOf
    );
    expect(slicReference(image, window, 12, 10, 0).groupOf).not.toEqual(defaults.groupOf);
  });
});

describe('limits and corners of the connected part and the generator', () => {
  it('does not carry a fill from the start of a row to the end of the row before', () => {
    const labels = Uint8Array.from([0, 0, 1, 1, 0, 0]);
    expect(keepConnected(labels, 3, 2, [3]).keptCount).toBe(1);
    expect(keepConnected(labels, 3, 2, [2]).keptCount).toBe(1);
    expect([...keepConnected(labels, 3, 2, [3]).kept]).toEqual([0, 0, 0, 1, 0, 0]);
  });

  it('pads by no margin at all when asked for none, and by 32 when not asked', () => {
    const flat: ImageRgba = { width: 80, height: 80, data: new Uint8ClampedArray(80 * 80 * 4).fill(128) };
    const none = regionOf(selectRegion(flat, { revision: 1, seeds: [{ x: 40, y: 40 }], margin: 0 }));
    expect(none.window).toEqual({ x: 40, y: 40, width: 1, height: 1 });
    const usual = regionOf(selectRegion(flat, { revision: 1, seeds: [{ x: 40, y: 40 }] }));
    expect(usual.window).toEqual({ x: 8, y: 8, width: 65, height: 65 });
  });

  it('counts the pixels the cut chose and no seed reaches, whichever pixel of the window they are', () => {
    const { image: red, data: redData } = paintable(6, 4);
    for (let k = 0; k < 24; k += 1) redData.set([200, 0, 0, 255], k * 4);
    // The seed is the first pixel of the window, which is also the first pixel the count must include.
    const whole = regionOf(selectRegion(red, { revision: 1, seeds: [{ x: 0, y: 0 }], margin: 100 }));
    expect(whole.selectedCount).toBe(24);
    expect(whole.disconnectedCount).toBe(0);
    const twoSeeds = regionOf(
      selectRegion(FIXTURES.disc.image, { revision: 1, seeds: FIXTURES.disc.seeds, margin: 100 })
    );
    expect(twoSeeds.selectedCount + twoSeeds.disconnectedCount).toBe(FIXTURES.disc.truth.reduce((a, b) => a + b, 0));
  });

  it('accepts the largest window area and refuses one more', () => {
    const image = FIXTURES.disc.image;
    expect(() => new GraphCutJob(image, { revision: 1, seeds: [{ x: 5, y: 5 }], maxArea: MAX_NODES })).not.toThrow();
    expect(() => new GraphCutJob(image, { revision: 1, seeds: [{ x: 5, y: 5 }], maxArea: MAX_NODES + 1 })).toThrow(
      RangeError
    );
  });

  it('calls a side clipped when the window ends one pixel in from the image edge, and not when it ends at it', () => {
    const flat: ImageRgba = { width: 20, height: 20, data: new Uint8ClampedArray(20 * 20 * 4).fill(128) };
    const sides = (x: number, y: number) => regionOf(selectRegion(flat, { revision: 1, seeds: [{ x, y }], margin: 2 }));
    const all = { left: true, top: true, right: true, bottom: true };
    // Windows 1 pixel in from the top left, and 1 pixel short of the bottom right.
    expect(sides(3, 3).window).toEqual({ x: 1, y: 1, width: 5, height: 5 });
    expect(sides(3, 3).clipped).toEqual(all);
    expect(sides(16, 16).window).toEqual({ x: 14, y: 14, width: 5, height: 5 });
    expect(sides(16, 16).clipped).toEqual(all);
    // Windows that end at the image's edge are not cut short there.
    expect(sides(17, 17).window).toEqual({ x: 15, y: 15, width: 5, height: 5 });
    expect(sides(17, 17).clipped).toEqual({ left: true, top: true, right: false, bottom: false });
    expect(sides(2, 2).window).toEqual({ x: 0, y: 0, width: 5, height: 5 });
    expect(sides(2, 2).clipped).toEqual({ left: false, top: false, right: true, bottom: true });
    expect(sides(1, 18).clipped).toEqual({ left: false, top: true, right: true, bottom: false });
  });

  it('tells which sides of the window the selection touches, whichever pixel of the side it touches', () => {
    // A red bar down a blue image, x 15 to 22, y 0 to 18; the seed at (19, 15) and a margin of 5 give the window
    // x 14 to 24, y 10 to 20: the bar reaches the top of the window but not its left (it starts one pixel in), nor
    // its right, nor its bottom.
    const { image, data: imageData } = paintable(60, 60);
    for (let y = 0; y < 60; y += 1) {
      for (let x = 0; x < 60; x += 1)
        imageData.set(x >= 15 && x <= 22 && y <= 18 ? [200, 0, 0, 255] : [0, 0, 200, 255], (y * 60 + x) * 4);
    }
    const bar = regionOf(selectRegion(image, { revision: 1, seeds: [{ x: 19, y: 15 }], margin: 5 }));
    expect(bar.window).toEqual({ x: 14, y: 10, width: 11, height: 11 });
    expect(bar.selectedCount).toBe(8 * 9);
    expect(bar.clipped).toEqual({ left: false, top: true, right: false, bottom: false });
    // The same bar seen from the side: a window that its left end reaches, and not its top.
    const { image: side, data: sideData } = paintable(60, 60);
    for (let y = 0; y < 60; y += 1) {
      for (let x = 0; x < 60; x += 1)
        sideData.set(y >= 15 && y <= 22 && x <= 18 ? [200, 0, 0, 255] : [0, 0, 200, 255], (y * 60 + x) * 4);
    }
    const across = regionOf(selectRegion(side, { revision: 1, seeds: [{ x: 15, y: 19 }], margin: 5 }));
    expect(across.window).toEqual({ x: 10, y: 14, width: 11, height: 11 });
    expect(across.clipped).toEqual({ left: true, top: false, right: false, bottom: false });
  });
});
