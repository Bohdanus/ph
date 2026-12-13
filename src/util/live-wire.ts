/**
 * Live-wire path reference for the Magnetic Lasso (PEWORK-131).
 *
 * WHAT THIS IS. A CPU reference, not wired into any tool. It answers four questions the optimised solver and the
 * tool have to agree on before either is written:
 *
 *  1. COST MODEL (`live-wire-cost-v1`). Whole numbers only. Entering a pixel costs `step * node`, where the step is
 *     5 for a straight move and 7 for a diagonal one (the 5-7 chamfer weights, 1 % off the true square root of
 *     two) and the node cost is `16 + round(16 * edgeWeight * (1 - gradient / maxGradient))`, with the legacy
 *     `edgeWeight = 2 + contrast * 0.08`. So a node costs 16 on the strongest edge and up to 176 on a flat one,
 *     and a step at most 1232. Integers make the answer exact: no rounding, no order-dependent sums, the same
 *     bits on a CPU, a worker and a shader.
 *  2. TIE POLICY. The cheapest path is rarely unique. The path returned is the CANONICAL one: walking back from
 *     the end, take at each pixel the lowest-index neighbour that lies on some cheapest path (index = row-major
 *     position, so up-left first). It is a function of the distance field alone, so every solver that computes
 *     the same distances returns the same path, whatever order it explored in. That is what lets a test compare
 *     solvers path for path, and a stale reply be replayed.
 *  3. WINDOW. The search runs in the box that holds the anchor and the cursor, padded by the search radius (at
 *     least 4 pixels) and clipped to the image: the legacy rule, now a pure function of (anchor, cursor, radius).
 *     A cursor outside the image is clamped to it. A window over `maxArea` pixels, or an image with no gradient,
 *     gives a straight 8-connected line and says why, where the legacy code silently returned a line sampled
 *     every 2 pixels with gaps.
 *  4. COOLING AND ANCHORS. A path that has stopped changing is fastened: when the last `updates` live paths from
 *     the anchor share a prefix at least `minLength` long, an anchor is placed at its last pixel and the segment
 *     up to it is committed. A click places an anchor at the clicked pixel whatever the paths did. The committed
 *     contour is 8-connected by construction and undo removes one anchor and its segment.
 *
 * Three independent solvers: Bellman-Ford (the definition), a binary-heap Dijkstra, and a resumable bucket queue
 * (Dial). A brute-force enumeration of simple paths checks the cost on tiny grids.
 */
import type { Point } from '../contexts/general-types.ts';
import type { EdgeMap } from './magneticLasso.ts';

export const COST_MODEL = 'live-wire-cost-v1';
export const ORTHOGONAL_STEP = 5;
export const DIAGONAL_STEP = 7;
export const NODE_SCALE = 16;
/** The legacy edge weight at contrast 100 is 2 + 100 * 0.08 = 10, so a node costs at most NODE_SCALE * 11. */
export const MAX_NODE_COST = NODE_SCALE * 11;
export const MAX_STEP_COST = DIAGONAL_STEP * MAX_NODE_COST;
export const DEFAULT_MAX_AREA = 32_000;
export const MIN_SEARCH_RADIUS = 4;
/** The value of an unreached pixel in a distance field. */
export const UNREACHED = -1;

export type CostGrid = { width: number; height: number; cost: ArrayLike<number> };
export type Rect = { x: number; y: number; width: number; height: number };

/** Neighbour offsets in increasing row-major index order (up-left first), which is the tie policy's order. */
const OFFSETS: ReadonlyArray<readonly [number, number]> = [
  [-1, -1],
  [0, -1],
  [1, -1],
  [-1, 0],
  [1, 0],
  [-1, 1],
  [0, 1],
  [1, 1],
];

function stepWeight(dx: number, dy: number): number {
  return dx !== 0 && dy !== 0 ? DIAGONAL_STEP : ORTHOGONAL_STEP;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function isPositiveInteger(value: number): boolean {
  return Number.isInteger(value) && value >= 1;
}

function checkGrid(grid: CostGrid): void {
  const { width, height, cost } = grid;
  if (!isPositiveInteger(width) || !isPositiveInteger(height)) {
    throw new RangeError(`a grid needs a positive whole width and height, got ${width} by ${height}`);
  }
  if (cost.length !== width * height)
    throw new RangeError(`the grid has ${cost.length} costs, ${width * height} expected`);
  for (let i = 0; i < cost.length; i += 1) {
    const value = cost[i];
    if (!Number.isInteger(value) || value < 1 || value > MAX_NODE_COST) {
      throw new RangeError(`a node cost must be a whole number from 1 to ${MAX_NODE_COST}, got ${value}`);
    }
  }
}

function checkPoint(grid: CostGrid, point: Point, name: string): number {
  if (
    !Number.isInteger(point.x) ||
    !Number.isInteger(point.y) ||
    point.x < 0 ||
    point.y < 0 ||
    point.x >= grid.width ||
    point.y >= grid.height
  ) {
    throw new RangeError(`${name} (${point.x}, ${point.y}) is not a pixel of the ${grid.width} by ${grid.height} grid`);
  }
  return point.y * grid.width + point.x;
}

// ---------------------------------------------------------------------------------------------------------------
// Cost model
// ---------------------------------------------------------------------------------------------------------------

/** The integer node costs of a window of an edge map; see the cost model above. */
export function buildCostGrid(edgeMap: EdgeMap, window: Rect, edgeContrast: number): CostGrid {
  if (!Number.isFinite(edgeContrast))
    throw new RangeError(`edge contrast must be a finite number, got ${edgeContrast}`);
  if (!Number.isFinite(edgeMap.maxGradient)) {
    throw new RangeError(`the edge map's largest gradient must be a finite number, got ${edgeMap.maxGradient}`);
  }
  if (edgeMap.gradientMagnitude.length !== edgeMap.width * edgeMap.height) {
    throw new RangeError('the edge map does not have width * height gradients');
  }
  if (
    !isPositiveInteger(window.width) ||
    !isPositiveInteger(window.height) ||
    !Number.isInteger(window.x) ||
    !Number.isInteger(window.y) ||
    window.x < 0 ||
    window.y < 0 ||
    window.x + window.width > edgeMap.width ||
    window.y + window.height > edgeMap.height
  ) {
    throw new RangeError('the window is not inside the edge map');
  }
  const edgeWeight = 2 + clamp(edgeContrast, 0, 100) * 0.08;
  const cost = new Uint8Array(window.width * window.height);
  for (let y = 0; y < window.height; y += 1) {
    for (let x = 0; x < window.width; x += 1) {
      const gradient = edgeMap.gradientMagnitude[(y + window.y) * edgeMap.width + x + window.x];
      const normalized = edgeMap.maxGradient > 0 ? clamp(gradient / edgeMap.maxGradient, 0, 1) : 0;
      cost[y * window.width + x] = NODE_SCALE + Math.round(NODE_SCALE * edgeWeight * (1 - normalized));
    }
  }
  return { width: window.width, height: window.height, cost };
}

/** The cost of a path: the sum over its steps of the step weight times the cost of the pixel entered. */
export function pathCost(grid: CostGrid, path: readonly Point[]): number {
  checkGrid(grid);
  let total = 0;
  for (let i = 1; i < path.length; i += 1) {
    const dx = path[i].x - path[i - 1].x;
    const dy = path[i].y - path[i - 1].y;
    if (Math.abs(dx) > 1 || Math.abs(dy) > 1 || (dx === 0 && dy === 0)) {
      throw new RangeError(`step ${i} of the path is not a move to a neighbouring pixel`);
    }
    const index = checkPoint(grid, path[i], 'a path pixel');
    total += stepWeight(dx, dy) * grid.cost[index];
  }
  return total;
}

/** A path is valid when it runs from `start` to `end`, stays in the grid, moves to a neighbour each step and never revisits a pixel. */
export function isValidPath(grid: CostGrid, path: readonly Point[], start: Point, end: Point): boolean {
  if (path.length === 0) return false;
  if (path[0].x !== start.x || path[0].y !== start.y) return false;
  if (path[path.length - 1].x !== end.x || path[path.length - 1].y !== end.y) return false;
  const seen = new Set<number>();
  for (let i = 0; i < path.length; i += 1) {
    const p = path[i];
    if (
      !Number.isInteger(p.x) ||
      !Number.isInteger(p.y) ||
      p.x < 0 ||
      p.y < 0 ||
      p.x >= grid.width ||
      p.y >= grid.height
    ) {
      return false;
    }
    const key = p.y * grid.width + p.x;
    if (seen.has(key)) return false;
    seen.add(key);
    if (i > 0) {
      const dx = p.x - path[i - 1].x;
      const dy = p.y - path[i - 1].y;
      if (Math.abs(dx) > 1 || Math.abs(dy) > 1) return false;
    }
  }
  return true;
}

// ---------------------------------------------------------------------------------------------------------------
// Solvers
// ---------------------------------------------------------------------------------------------------------------

/**
 * The definition: relax every edge until nothing changes. Slow and obviously right; the other solvers are checked
 * against it. Distances are whole numbers, `UNREACHED` for a pixel nothing reaches (none, in a rectangle).
 */
export function bellmanFordDistances(grid: CostGrid, start: Point): Int32Array {
  checkGrid(grid);
  const s = checkPoint(grid, start, 'the start');
  const { width, height, cost } = grid;
  const dist = new Int32Array(width * height).fill(UNREACHED);
  dist[s] = 0;
  let changed = true;
  while (changed) {
    changed = false;
    for (let q = 0; q < dist.length; q += 1) {
      if (dist[q] === UNREACHED) continue;
      const qx = q % width;
      const qy = Math.floor(q / width);
      for (const [dx, dy] of OFFSETS) {
        const px = qx + dx;
        const py = qy + dy;
        if (px < 0 || py < 0 || px >= width || py >= height) continue;
        const p = py * width + px;
        const next = dist[q] + stepWeight(dx, dy) * cost[p];
        if (dist[p] === UNREACHED || next < dist[p]) {
          dist[p] = next;
          changed = true;
        }
      }
    }
  }
  return dist;
}

/**
 * Binary-heap Dijkstra with lazy deletion. With `end`, it stops when that pixel is taken from the heap; every
 * pixel with a smaller distance has been taken by then, so those distances are final, and the others hold an upper
 * bound or `UNREACHED`.
 */
export function dijkstraDistances(grid: CostGrid, start: Point, end?: Point): Int32Array {
  checkGrid(grid);
  const s = checkPoint(grid, start, 'the start');
  const e = end ? checkPoint(grid, end, 'the end') : -1;
  const { width, height, cost } = grid;
  const dist = new Int32Array(width * height).fill(UNREACHED);
  const done = new Uint8Array(width * height);
  const keys: number[] = [];
  const nodes: number[] = [];
  const less = (a: number, b: number): boolean => keys[a] < keys[b] || (keys[a] === keys[b] && nodes[a] < nodes[b]);
  const swap = (a: number, b: number): void => {
    [keys[a], keys[b]] = [keys[b], keys[a]];
    [nodes[a], nodes[b]] = [nodes[b], nodes[a]];
  };
  const push = (key: number, node: number): void => {
    keys.push(key);
    nodes.push(node);
    let i = keys.length - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (!less(i, parent)) break;
      swap(i, parent);
      i = parent;
    }
  };
  const pop = (): [number, number] => {
    const top: [number, number] = [keys[0], nodes[0]];
    const lastKey = keys.pop() as number;
    const lastNode = nodes.pop() as number;
    if (keys.length > 0) {
      keys[0] = lastKey;
      nodes[0] = lastNode;
      let i = 0;
      for (;;) {
        const left = 2 * i + 1;
        const right = left + 1;
        let smallest = i;
        if (left < keys.length && less(left, smallest)) smallest = left;
        if (right < keys.length && less(right, smallest)) smallest = right;
        if (smallest === i) break;
        swap(i, smallest);
        i = smallest;
      }
    }
    return top;
  };
  dist[s] = 0;
  push(0, s);
  while (keys.length > 0) {
    const [key, u] = pop();
    if (done[u] || key !== dist[u]) continue;
    done[u] = 1;
    if (u === e) break;
    const ux = u % width;
    const uy = Math.floor(u / width);
    for (const [dx, dy] of OFFSETS) {
      const vx = ux + dx;
      const vy = uy + dy;
      if (vx < 0 || vy < 0 || vx >= width || vy >= height) continue;
      const v = vy * width + vx;
      if (done[v]) continue;
      const next = dist[u] + stepWeight(dx, dy) * cost[v];
      if (dist[v] === UNREACHED || next < dist[v]) {
        dist[v] = next;
        push(next, v);
      }
    }
  }
  return dist;
}

/**
 * The cost of the cheapest path by trying every simple path. Only for grids of at most 16 pixels, as a check on
 * the solvers that does not share their relaxation logic.
 */
export function bruteForceMinCost(grid: CostGrid, start: Point, end: Point): number {
  checkGrid(grid);
  const s = checkPoint(grid, start, 'the start');
  const e = checkPoint(grid, end, 'the end');
  const { width, height, cost } = grid;
  if (width * height > 16) throw new RangeError('the brute-force check is only for grids of at most 16 pixels');
  const visited = new Uint8Array(width * height);
  let best = Number.POSITIVE_INFINITY;
  const walk = (u: number, soFar: number): void => {
    if (soFar >= best) return;
    if (u === e) {
      best = soFar;
      return;
    }
    const ux = u % width;
    const uy = Math.floor(u / width);
    for (const [dx, dy] of OFFSETS) {
      const vx = ux + dx;
      const vy = uy + dy;
      if (vx < 0 || vy < 0 || vx >= width || vy >= height) continue;
      const v = vy * width + vx;
      if (visited[v]) continue;
      visited[v] = 1;
      walk(v, soFar + stepWeight(dx, dy) * cost[v]);
      visited[v] = 0;
    }
  };
  visited[s] = 1;
  walk(s, 0);
  return best;
}

/**
 * Bytes the bucket solver holds for a window of `area` pixels at worst: the node cost (1), the distance (4), the
 * settled flag (1) and the two list links (4 each) per pixel, and a ring of `MAX_STEP_COST + 1` bucket heads.
 */
export function bucketWorkspaceBytes(area: number): number {
  if (!Number.isInteger(area) || area < 0) throw new RangeError(`area must be a whole number, got ${area}`);
  return area * (1 + 4 + 1 + 4 + 4) + (MAX_STEP_COST + 1) * 4;
}

/**
 * Dial's bucket queue as a resumable job. Tentative distances in the queue always lie within one step cost of the
 * level being served, so a ring of `maxStep + 1` buckets is enough, and each pixel sits in at most one bucket
 * (a shorter route moves it), so no entry is ever stale. `step` settles up to a number of pixels and can be
 * called again later; `cancel` stops it for good.
 */
export class BucketSolver {
  readonly width: number;
  readonly height: number;
  /** Final for every settled pixel; an upper bound or `UNREACHED` for the others. */
  readonly dist: Int32Array;
  private readonly cost: Uint8Array;
  private readonly settled: Uint8Array;
  private readonly next: Int32Array;
  private readonly prev: Int32Array;
  private readonly head: Int32Array;
  private readonly ring: number;
  private readonly endIndex: number;
  private level = 0;
  private queued = 0;
  private count = 0;
  private finished = false;
  private stopped = false;

  constructor(grid: CostGrid, start: Point, end?: Point) {
    checkGrid(grid);
    const s = checkPoint(grid, start, 'the start');
    this.endIndex = end ? checkPoint(grid, end, 'the end') : -1;
    this.width = grid.width;
    this.height = grid.height;
    const area = grid.width * grid.height;
    this.cost = Uint8Array.from(grid.cost as ArrayLike<number>);
    let highest = 1;
    for (let i = 0; i < area; i += 1) highest = Math.max(highest, this.cost[i]);
    this.ring = DIAGONAL_STEP * highest + 1;
    this.dist = new Int32Array(area).fill(UNREACHED);
    this.settled = new Uint8Array(area);
    this.next = new Int32Array(area).fill(-1);
    this.prev = new Int32Array(area).fill(-1);
    this.head = new Int32Array(this.ring).fill(-1);
    this.dist[s] = 0;
    this.link(s, 0);
  }

  get done(): boolean {
    return this.finished || this.stopped;
  }

  get cancelled(): boolean {
    return this.stopped;
  }

  /** How many pixels are settled so far. */
  get settledCount(): number {
    return this.count;
  }

  isSettled(index: number): boolean {
    return this.settled[index] === 1;
  }

  cancel(): void {
    this.stopped = true;
  }

  /** Settle up to `maxPixels` more pixels; returns the number settled so far. Does nothing once done. */
  step(maxPixels: number): number {
    if (!Number.isInteger(maxPixels) || maxPixels < 0) {
      throw new RangeError(`the step budget must be a non-negative whole number, got ${maxPixels}`);
    }
    if (this.done) return this.count;
    let budget = maxPixels;
    while (budget > 0) {
      if (this.queued === 0) {
        this.finished = true;
        break;
      }
      const bucket = this.level % this.ring;
      const u = this.head[bucket];
      if (u === -1) {
        this.level += 1;
        continue;
      }
      this.head[bucket] = this.next[u];
      if (this.next[u] !== -1) this.prev[this.next[u]] = -1;
      this.queued -= 1;
      this.settled[u] = 1;
      this.count += 1;
      budget -= 1;
      if (u === this.endIndex) {
        this.finished = true;
        break;
      }
      const ux = u % this.width;
      const uy = Math.floor(u / this.width);
      for (const [dx, dy] of OFFSETS) {
        const vx = ux + dx;
        const vy = uy + dy;
        if (vx < 0 || vy < 0 || vx >= this.width || vy >= this.height) continue;
        const v = vy * this.width + vx;
        if (this.settled[v]) continue;
        const candidate = this.dist[u] + stepWeight(dx, dy) * this.cost[v];
        if (this.dist[v] === UNREACHED) {
          this.dist[v] = candidate;
          this.link(v, candidate);
        } else if (candidate < this.dist[v]) {
          this.unlink(v);
          this.dist[v] = candidate;
          this.link(v, candidate);
        }
      }
    }
    return this.count;
  }

  /** Run to the end of the search. */
  run(): void {
    this.step(Number.MAX_SAFE_INTEGER);
  }

  private link(node: number, distance: number): void {
    const bucket = distance % this.ring;
    const first = this.head[bucket];
    this.next[node] = first;
    this.prev[node] = -1;
    if (first !== -1) this.prev[first] = node;
    this.head[bucket] = node;
    this.queued += 1;
  }

  private unlink(node: number): void {
    const bucket = this.dist[node] % this.ring;
    const before = this.prev[node];
    const after = this.next[node];
    if (before === -1) this.head[bucket] = after;
    else this.next[before] = after;
    if (after !== -1) this.prev[after] = before;
    this.queued -= 1;
  }
}

/**
 * The canonical cheapest path from `start` to `end` read off a distance field: walking back from the end, the
 * lowest-index neighbour whose distance plus the step into this pixel equals this pixel's distance. Needs every
 * pixel cheaper than the end to be final, which a search that stopped at the end guarantees. Null when the end is
 * unreached or the field is inconsistent.
 */
export function canonicalPath(grid: CostGrid, dist: ArrayLike<number>, start: Point, end: Point): Point[] | null {
  checkGrid(grid);
  const s = checkPoint(grid, start, 'the start');
  const e = checkPoint(grid, end, 'the end');
  const { width, height, cost } = grid;
  if (dist[e] === UNREACHED || dist[s] !== 0) return null;
  const reversed: Point[] = [{ x: end.x, y: end.y }];
  let p = e;
  while (p !== s) {
    const px = p % width;
    const py = Math.floor(p / width);
    let chosen = -1;
    for (const [dx, dy] of OFFSETS) {
      const qx = px + dx;
      const qy = py + dy;
      if (qx < 0 || qy < 0 || qx >= width || qy >= height) continue;
      const q = qy * width + qx;
      if (dist[q] === UNREACHED) continue;
      // The step from q into p goes by (-dx, -dy).
      if (dist[q] + stepWeight(dx, dy) * cost[p] === dist[p]) {
        chosen = q;
        break;
      }
    }
    if (chosen === -1) return null;
    p = chosen;
    reversed.push({ x: p % width, y: Math.floor(p / width) });
  }
  return reversed.reverse();
}

export type SolverKind = 'heap' | 'bucket';

/** Cheapest path and its cost by the named solver, stopping at the end. */
export function solveShortestPath(
  grid: CostGrid,
  start: Point,
  end: Point,
  solver: SolverKind = 'bucket'
): { path: Point[]; cost: number } {
  let dist: ArrayLike<number>;
  if (solver === 'heap') {
    dist = dijkstraDistances(grid, start, end);
  } else {
    const job = new BucketSolver(grid, start, end);
    job.run();
    dist = job.dist;
  }
  const path = canonicalPath(grid, dist, start, end);
  if (!path) throw new RangeError('no path between the two pixels');
  return { path, cost: dist[end.y * grid.width + end.x] };
}

// ---------------------------------------------------------------------------------------------------------------
// Window, line, request and job
// ---------------------------------------------------------------------------------------------------------------

export type WindowPlan = {
  /** The anchor and the cursor as pixels of the image: clamped to it, then rounded. */
  start: Point;
  end: Point;
  window: Rect;
  area: number;
  /** True when the anchor or the cursor was outside the image. */
  clamped: boolean;
};

function checkFinitePoint(point: Point, name: string): void {
  if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) {
    throw new RangeError(`${name} must have finite coordinates, got (${point.x}, ${point.y})`);
  }
}

/** The search window of an anchor and a cursor in an image; the legacy rule as a pure function. */
export function planWindow(
  size: { width: number; height: number },
  from: Point,
  to: Point,
  searchRadius: number
): WindowPlan {
  if (!isPositiveInteger(size.width) || !isPositiveInteger(size.height)) {
    throw new RangeError(`the image needs a positive whole size, got ${size.width} by ${size.height}`);
  }
  checkFinitePoint(from, 'the anchor');
  checkFinitePoint(to, 'the cursor');
  if (!Number.isFinite(searchRadius)) throw new RangeError(`the search radius must be finite, got ${searchRadius}`);
  const cx = (point: Point) => clamp(point.x, 0, size.width - 1);
  const cy = (point: Point) => clamp(point.y, 0, size.height - 1);
  const start = { x: Math.round(cx(from)), y: Math.round(cy(from)) };
  const end = { x: Math.round(cx(to)), y: Math.round(cy(to)) };
  const clamped = cx(from) !== from.x || cy(from) !== from.y || cx(to) !== to.x || cy(to) !== to.y;
  const radius = Math.max(MIN_SEARCH_RADIUS, Math.round(searchRadius));
  const minX = Math.max(0, Math.min(start.x, end.x) - radius);
  const minY = Math.max(0, Math.min(start.y, end.y) - radius);
  const maxX = Math.min(size.width - 1, Math.max(start.x, end.x) + radius);
  const maxY = Math.min(size.height - 1, Math.max(start.y, end.y) + radius);
  const window = { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 };
  return { start, end, window, area: window.width * window.height, clamped };
}

/** The pixels of a straight 8-connected line, both ends included (Bresenham). */
export function lineBetween(a: Point, b: Point): Point[] {
  if (![a.x, a.y, b.x, b.y].every(Number.isInteger)) throw new RangeError('a line needs whole-pixel ends');
  const points: Point[] = [];
  const dx = Math.abs(b.x - a.x);
  const dy = -Math.abs(b.y - a.y);
  const sx = a.x < b.x ? 1 : -1;
  const sy = a.y < b.y ? 1 : -1;
  let err = dx + dy;
  let x = a.x;
  let y = a.y;
  for (;;) {
    points.push({ x, y });
    if (x === b.x && y === b.y) break;
    const doubled = 2 * err;
    if (doubled >= dy) {
      err += dy;
      x += sx;
    }
    if (doubled <= dx) {
      err += dx;
      y += sy;
    }
  }
  return points;
}

export type LiveWireRequest = {
  /** The source revision the edge map was made from; part of the key, so a late reply for an old one is refused. */
  revision: number;
  from: Point;
  to: Point;
  searchRadius: number;
  edgeContrast: number;
  maxArea?: number;
};

export type LiveWireResult = {
  kind: 'solved' | 'line';
  /** Why it is a line: the window was larger than `maxArea`, or the edge map has no gradient at all. */
  reason: 'window-too-large' | 'flat-field' | null;
  /** Image pixels, 8-connected, from `start` to `end`, no pixel twice. */
  path: Point[];
  /** The integer cost of the path under `live-wire-cost-v1`; null for a line. */
  cost: number | null;
  window: Rect;
  start: Point;
  end: Point;
  clamped: boolean;
  key: string;
};

/** The identity of a request: a reply is current only while the live request has the same key. */
export function liveWireKey(request: LiveWireRequest): string {
  return JSON.stringify([
    request.revision,
    request.from.x,
    request.from.y,
    request.to.x,
    request.to.y,
    request.searchRadius,
    request.edgeContrast,
    request.maxArea ?? null,
  ]);
}

/** A search for one request as a job: bounded steps, cancellable, and a result only for the live key. */
export class LiveWireJob {
  readonly key: string;
  private readonly plan: WindowPlan;
  private readonly solver: BucketSolver | null;
  private readonly grid: CostGrid | null;
  private readonly immediate: LiveWireResult | null;
  private stopped = false;

  constructor(edgeMap: EdgeMap, request: LiveWireRequest) {
    this.key = liveWireKey(request);
    const maxArea = request.maxArea ?? DEFAULT_MAX_AREA;
    if (!isPositiveInteger(maxArea)) {
      throw new RangeError(`the largest window area must be a positive whole number, got ${maxArea}`);
    }
    if (!Number.isFinite(edgeMap.maxGradient)) {
      throw new RangeError(`the edge map's largest gradient must be a finite number, got ${edgeMap.maxGradient}`);
    }
    this.plan = planWindow(edgeMap, request.from, request.to, request.searchRadius);
    const { start, end, window, area, clamped } = this.plan;
    const line = (reason: 'window-too-large' | 'flat-field'): LiveWireResult => ({
      kind: 'line',
      reason,
      path: lineBetween(start, end),
      cost: null,
      window,
      start,
      end,
      clamped,
      key: this.key,
    });
    if (area > maxArea) {
      this.immediate = line('window-too-large');
    } else if (!(edgeMap.maxGradient > 0)) {
      this.immediate = line('flat-field');
    } else {
      this.immediate = null;
    }
    if (this.immediate) {
      this.grid = null;
      this.solver = null;
      return;
    }
    this.grid = buildCostGrid(edgeMap, window, request.edgeContrast);
    this.solver = new BucketSolver(
      this.grid,
      { x: start.x - window.x, y: start.y - window.y },
      { x: end.x - window.x, y: end.y - window.y }
    );
  }

  get done(): boolean {
    return this.stopped || this.immediate !== null || (this.solver?.done ?? true);
  }

  get cancelled(): boolean {
    return this.stopped;
  }

  /** Settle up to `maxPixels` more pixels of the search. */
  step(maxPixels: number): void {
    if (!Number.isInteger(maxPixels) || maxPixels < 0) {
      throw new RangeError(`the step budget must be a non-negative whole number, got ${maxPixels}`);
    }
    if (this.stopped) return;
    this.solver?.step(maxPixels);
  }

  cancel(): void {
    this.stopped = true;
    this.solver?.cancel();
  }

  /** The result, or null when cancelled, unfinished, or made for a request other than the live one. */
  finish(liveKey: string): LiveWireResult | null {
    if (this.stopped || !this.done || liveKey !== this.key) return null;
    if (this.immediate) return this.immediate;
    const { start, end, window, clamped } = this.plan;
    const grid = this.grid as CostGrid;
    const solver = this.solver as BucketSolver;
    const localStart = { x: start.x - window.x, y: start.y - window.y };
    const localEnd = { x: end.x - window.x, y: end.y - window.y };
    const local = canonicalPath(grid, solver.dist, localStart, localEnd);
    if (!local) throw new RangeError('the search finished without reaching the cursor');
    return {
      kind: 'solved',
      reason: null,
      path: local.map((p) => ({ x: p.x + window.x, y: p.y + window.y })),
      cost: solver.dist[localEnd.y * grid.width + localEnd.x],
      window,
      start,
      end,
      clamped,
      key: this.key,
    };
  }
}

/** The whole search at once. */
export function findLiveWirePath(edgeMap: EdgeMap, request: LiveWireRequest): LiveWireResult {
  const job = new LiveWireJob(edgeMap, request);
  while (!job.done) job.step(4096);
  return job.finish(job.key) as LiveWireResult;
}

// ---------------------------------------------------------------------------------------------------------------
// Contour, cooling and anchors
// ---------------------------------------------------------------------------------------------------------------

export type Contour = {
  /** The whole chain of pixels from the first anchor on, 8-connected. */
  points: readonly Point[];
  /** Index into `points` of each anchor; the first is 0. */
  anchorIndex: readonly number[];
  /** A closed contour has had the path back to its first anchor appended and takes no more segments. */
  closed: boolean;
};

function samePoint(a: Point, b: Point): boolean {
  return a.x === b.x && a.y === b.y;
}

function isStep(a: Point, b: Point): boolean {
  const dx = Math.abs(a.x - b.x);
  const dy = Math.abs(a.y - b.y);
  return dx <= 1 && dy <= 1 && dx + dy > 0;
}

export function startContour(anchor: Point): Contour {
  if (!Number.isInteger(anchor.x) || !Number.isInteger(anchor.y)) throw new RangeError('an anchor is a whole pixel');
  return { points: [{ x: anchor.x, y: anchor.y }], anchorIndex: [0], closed: false };
}

export function contourAnchors(contour: Contour): Point[] {
  return contour.anchorIndex.map((i) => contour.points[i]);
}

function checkSegment(contour: Contour, path: readonly Point[], target: Point | null): void {
  if (contour.closed) throw new RangeError('a closed contour takes no more segments');
  const last = contour.points[contour.points.length - 1];
  if (path.length < 2) throw new RangeError('a segment has at least two pixels');
  if (!samePoint(path[0], last)) throw new RangeError('a segment starts at the last anchor');
  for (let i = 1; i < path.length; i += 1) {
    if (!isStep(path[i - 1], path[i])) throw new RangeError(`pixel ${i} of the segment is not next to the one before`);
  }
  if (target && !samePoint(path[path.length - 1], target))
    throw new RangeError('the closing path ends at the first anchor');
}

/** Commit a segment from the last anchor; its last pixel becomes the new anchor. */
export function appendSegment(contour: Contour, path: readonly Point[]): Contour {
  checkSegment(contour, path, null);
  const points = [...contour.points, ...path.slice(1).map((p) => ({ x: p.x, y: p.y }))];
  return { points, anchorIndex: [...contour.anchorIndex, points.length - 1], closed: false };
}

/**
 * Undo one step: a closed contour is reopened (the closing path is dropped, every anchor stays); an open one loses
 * its last anchor and the segment that led to it; null when only the first anchor is left.
 */
export function popSegment(contour: Contour): Contour | null {
  if (contour.closed) {
    const lastAnchor = contour.anchorIndex[contour.anchorIndex.length - 1];
    return { points: contour.points.slice(0, lastAnchor + 1), anchorIndex: contour.anchorIndex, closed: false };
  }
  if (contour.anchorIndex.length <= 1) return null;
  const anchorIndex = contour.anchorIndex.slice(0, -1);
  return { points: contour.points.slice(0, anchorIndex[anchorIndex.length - 1] + 1), anchorIndex, closed: false };
}

/** Close the contour with the path from the last anchor back to the first. */
export function closeContour(contour: Contour, path: readonly Point[]): Contour {
  checkSegment(contour, path, contour.points[0]);
  const points = [...contour.points, ...path.slice(1, -1).map((p) => ({ x: p.x, y: p.y }))];
  return { points, anchorIndex: contour.anchorIndex, closed: true };
}

/** Every pixel is next to the one before, and every anchor index points at a pixel of the chain in order. */
export function isConnectedContour(contour: Contour): boolean {
  for (let i = 1; i < contour.points.length; i += 1) {
    if (!isStep(contour.points[i - 1], contour.points[i])) return false;
  }
  let previous = -1;
  for (const index of contour.anchorIndex) {
    if (!Number.isInteger(index) || index <= previous || index >= contour.points.length) return false;
    previous = index;
  }
  if (contour.closed && !isStep(contour.points[contour.points.length - 1], contour.points[0])) return false;
  return contour.anchorIndex[0] === 0;
}

export type CoolingOptions = {
  /** How many of the latest live paths must agree; at least 2. */
  updates: number;
  /** The agreed prefix must be at least this long, in pixels of path length (a diagonal step counts the square root of two). */
  minLength: number;
  /** Pixels of the live end that are never fastened, so the anchor stays behind the cursor. */
  tail: number;
};

function checkCooling(options: CoolingOptions): void {
  if (!Number.isInteger(options.updates) || options.updates < 2) {
    throw new RangeError(`cooling needs at least 2 updates, got ${options.updates}`);
  }
  if (!Number.isFinite(options.minLength) || options.minLength < 0) {
    throw new RangeError(`the cooling length must be a non-negative number, got ${options.minLength}`);
  }
  if (!Number.isInteger(options.tail) || options.tail < 0) {
    throw new RangeError(`the cooling tail must be a non-negative whole number, got ${options.tail}`);
  }
}

/** The number of leading pixels all the paths share. */
export function stablePrefixLength(paths: ReadonlyArray<readonly Point[]>): number {
  if (paths.length === 0) return 0;
  let shortest = Number.POSITIVE_INFINITY;
  for (const path of paths) shortest = Math.min(shortest, path.length);
  let length = 0;
  while (length < shortest && paths.every((path) => samePoint(path[length], paths[0][length]))) length += 1;
  return length;
}

/** The Euclidean length of a chain of pixels. */
export function chainLength(points: readonly Point[]): number {
  let total = 0;
  for (let i = 1; i < points.length; i += 1)
    total += Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
  return total;
}

/**
 * Where to fasten, as an index into the newest path, or null. Looks at the last `updates` paths of `history`
 * (oldest first); they must share a prefix that leaves `tail` pixels of every path live and is at least
 * `minLength` long. The index is the last pixel of that prefix.
 */
export function coolingIndex(history: ReadonlyArray<readonly Point[]>, options: CoolingOptions): number | null {
  checkCooling(options);
  if (history.length < options.updates) return null;
  const recent = history.slice(history.length - options.updates);
  let allowed = stablePrefixLength(recent);
  for (const path of recent) allowed = Math.min(allowed, path.length - options.tail);
  if (allowed < 2) return null;
  const index = allowed - 1;
  const newest = recent[recent.length - 1];
  return chainLength(newest.slice(0, index + 1)) >= options.minLength ? index : null;
}

export type Session = { contour: Contour; history: ReadonlyArray<readonly Point[]> };

export function startSession(anchor: Point): Session {
  return { contour: startContour(anchor), history: [] };
}

/**
 * One live path arrived for the current anchor. It joins the history; if the history now cools, the segment up
 * to the cooling pixel is committed and the history starts again from the new anchor.
 */
export function observe(
  session: Session,
  livePath: readonly Point[],
  options: CoolingOptions
): { session: Session; fastenedAt: number | null } {
  checkCooling(options);
  const last = session.contour.points[session.contour.points.length - 1];
  if (livePath.length === 0 || !samePoint(livePath[0], last))
    throw new RangeError('a live path starts at the last anchor');
  const history = [...session.history, livePath].slice(-options.updates);
  const index = coolingIndex(history, options);
  if (index === null) return { session: { contour: session.contour, history }, fastenedAt: null };
  return {
    session: { contour: appendSegment(session.contour, livePath.slice(0, index + 1)), history: [] },
    fastenedAt: index,
  };
}

/** A click: the anchor is exactly the pixel the live path ends at, whatever the history says. */
export function placeAnchor(session: Session, livePath: readonly Point[]): Session {
  return { contour: appendSegment(session.contour, livePath), history: [] };
}
