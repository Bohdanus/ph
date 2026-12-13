/**
 * Graph-cut Quick Selection reference (PEWORK-127).
 *
 * WHAT THIS IS. A CPU reference, not wired into any tool. The legacy Quick Selection grows a 4-connected flood
 * fill from every stroke seed; this module is the alternative generator the ticket asks for, with the pieces a
 * later optimised or GPU version has to agree with:
 *
 *  1. FLOW NETWORK AND SOLVER. Whole-number capacities, a Dinic max-flow that can be run in bounded steps and
 *     cancelled, a warm update (change any capacity, repair the flow, continue) and the canonical labelling: the
 *     smallest (or the largest) source side of a minimum cut, which is a function of the capacities alone, so any
 *     correct solver returns the same labels. Two independent oracles check it: an Edmonds-Karp on a dense matrix
 *     and an exhaustive enumeration of every cut.
 *  2. COST MODEL (`graph-cut-cost-v1`). Foreground seeds are hard constraints (an added capacity larger than every
 *     other capacity together, so the constraint is part of the network and a warm update can add or drop a
 *     seed). The data term of a pixel prefers foreground when its colour is close to a seed colour: the cost of
 *     calling a pixel background is `floor(U * db / (db + df))` where `df` is the squared RGBA distance to the
 *     nearest foreground sample and `db` is the squared distance to the nearest background sample, or the legacy
 *     tolerance squared when there are none. The smoothness term between neighbours is `floor(S * T2 / (T2 + d2))`
 *     (a rational form, so no `Math.exp` and the same bits on every engine) and diagonals count `70 / 99` of that,
 *     the 1 / sqrt(2) the Cauchy-Crofton length formula asks for.
 *  3. CONTRACTION. A grouping of pixels (blocks, or a small integer SLIC) turns into a smaller problem whose
 *     minimum is exactly the best labelling that is constant on every group; a group holding seeds of both kinds
 *     is split back into pixels. This is the coarse segmentation the ticket wants measured before it is adopted.
 *  4. GENERATOR. Seeds, a window, the cost model, optional contraction, the minimum cut and a last step that
 *     keeps only the foreground connected (4-connected, as the legacy fill) to a seed. A window over the pixel
 *     budget or the memory reservation gives an explicit fallback so the caller keeps the flood fill. A job runs
 *     in bounded steps, can be cancelled, and publishes only for its own key.
 */
import type { Point } from '../contexts/general-types.ts';

export const COST_MODEL = 'graph-cut-cost-v1';

export const SEED_NONE = 0;
export const SEED_FOREGROUND = 1;
export const SEED_BACKGROUND = 2;

export const MAX_NODES = 1 << 24;
/** Added to the terminal capacity of a seed; larger than the sum of every other capacity a problem may hold. */
export const HARD_CAPACITY = 2 ** 40;
export const DEFAULT_UNARY_SCALE = 1000;
export const DEFAULT_SMOOTHNESS = 400;
export const MAX_SCALE = 4096;
/** The squared colour distance below which an edge is as strong as it can be called; keeps flat windows sane. */
export const MIN_EDGE_SCALE = 100;
export const DIAGONAL_NUMERATOR = 70;
export const DIAGONAL_DENOMINATOR = 99;
export const MAX_SAMPLES = 64;
export const DEFAULT_TOLERANCE = 32;
export const DEFAULT_MARGIN = 32;
export const DEFAULT_MAX_AREA = 262_144;
const MAX_COLOUR_DISTANCE = Math.sqrt(255 * 255 * 4);

export type Rect = { x: number; y: number; width: number; height: number };
export type ImageRgba = { width: number; height: number; data: ArrayLike<number> };

function isWhole(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

// ---------------------------------------------------------------------------------------------------------------
// Flow network
// ---------------------------------------------------------------------------------------------------------------

export type FlowEdge = { from: number; to: number; capacity: number; reverseCapacity?: number };

/**
 * A flow network in arc pairs: edge `k` is arc `2k` (from -> to, capacity `capacity`) and arc `2k + 1` (to -> from,
 * capacity `reverseCapacity`). `flow[a]` is the net flow on arc `a`; `flow[a ^ 1]` is its negative, so the residual
 * capacity of arc `a` is `capacity[a] - flow[a]` and a reverse arc needs no extra bookkeeping.
 */
export class FlowNetwork {
  readonly nodeCount: number;
  readonly source: number;
  readonly sink: number;
  readonly edgeCount: number;
  readonly head: Int32Array;
  readonly capacity: Float64Array;
  readonly flow: Float64Array;
  readonly adjacencyStart: Int32Array;
  readonly adjacencyArcs: Int32Array;

  constructor(
    nodeCount: number,
    source: number,
    sink: number,
    tails: Int32Array,
    heads: Int32Array,
    capacities: Float64Array,
    reverseCapacities: Float64Array,
    edgeCount: number
  ) {
    this.nodeCount = nodeCount;
    this.source = source;
    this.sink = sink;
    this.edgeCount = edgeCount;
    this.head = new Int32Array(edgeCount * 2);
    this.capacity = new Float64Array(edgeCount * 2);
    this.flow = new Float64Array(edgeCount * 2);
    const degree = new Int32Array(nodeCount + 1);
    for (let k = 0; k < edgeCount; k += 1) {
      this.head[2 * k] = heads[k];
      this.head[2 * k + 1] = tails[k];
      this.capacity[2 * k] = capacities[k];
      this.capacity[2 * k + 1] = reverseCapacities[k];
      degree[tails[k] + 1] += 1;
      degree[heads[k] + 1] += 1;
    }
    for (let node = 0; node < nodeCount; node += 1) degree[node + 1] += degree[node];
    this.adjacencyStart = degree;
    this.adjacencyArcs = new Int32Array(edgeCount * 2);
    const fill = degree.slice(0, nodeCount);
    for (let arc = 0; arc < edgeCount * 2; arc += 1) {
      const tail = this.head[arc ^ 1];
      this.adjacencyArcs[fill[tail]] = arc;
      fill[tail] += 1;
    }
  }

  residual(arc: number): number {
    return this.capacity[arc] - this.flow[arc];
  }

  tail(arc: number): number {
    return this.head[arc ^ 1];
  }
}

export class FlowNetworkBuilder {
  readonly nodeCount: number;
  readonly source: number;
  readonly sink: number;
  private readonly tails: Int32Array;
  private readonly heads: Int32Array;
  private readonly capacities: Float64Array;
  private readonly reverseCapacities: Float64Array;
  private readonly limit: number;
  private count = 0;

  constructor(nodeCount: number, source: number, sink: number, edgeLimit: number) {
    if (!Number.isInteger(nodeCount) || nodeCount < 2 || nodeCount > MAX_NODES + 2) {
      throw new RangeError(`a network needs 2 to ${MAX_NODES + 2} nodes, got ${nodeCount}`);
    }
    if (!Number.isInteger(source) || !Number.isInteger(sink) || source < 0 || sink < 0) {
      throw new RangeError(`the source and the sink must be nodes, got ${source} and ${sink}`);
    }
    if (source >= nodeCount || sink >= nodeCount || source === sink) {
      throw new RangeError(
        `the source and the sink must be two different nodes of ${nodeCount}, got ${source}, ${sink}`
      );
    }
    if (!isWhole(edgeLimit)) throw new RangeError(`the edge limit must be a whole number, got ${edgeLimit}`);
    this.nodeCount = nodeCount;
    this.source = source;
    this.sink = sink;
    this.limit = edgeLimit;
    this.tails = new Int32Array(edgeLimit);
    this.heads = new Int32Array(edgeLimit);
    this.capacities = new Float64Array(edgeLimit);
    this.reverseCapacities = new Float64Array(edgeLimit);
  }

  addEdge(from: number, to: number, capacity: number, reverseCapacity = 0): number {
    if (this.count >= this.limit) throw new RangeError(`the network has no room for a ${this.limit + 1}th edge`);
    if (
      !Number.isInteger(from) ||
      !Number.isInteger(to) ||
      from < 0 ||
      to < 0 ||
      from >= this.nodeCount ||
      to >= this.nodeCount
    ) {
      throw new RangeError(`an edge needs two nodes of ${this.nodeCount}, got ${from} and ${to}`);
    }
    if (from === to) throw new RangeError(`an edge from node ${from} to itself is not allowed`);
    if (!isWhole(capacity) || !isWhole(reverseCapacity)) {
      throw new RangeError(`capacities must be whole numbers, got ${capacity} and ${reverseCapacity}`);
    }
    this.tails[this.count] = from;
    this.heads[this.count] = to;
    this.capacities[this.count] = capacity;
    this.reverseCapacities[this.count] = reverseCapacity;
    this.count += 1;
    return this.count - 1;
  }

  build(): FlowNetwork {
    return new FlowNetwork(
      this.nodeCount,
      this.source,
      this.sink,
      this.tails,
      this.heads,
      this.capacities,
      this.reverseCapacities,
      this.count
    );
  }
}

/** The bytes the network and the solver hold, so a caller can reserve them before building anything. */
export function flowWorkspaceBytes(nodeCount: number, edgeCount: number): number {
  const arcs = edgeCount * 2;
  // head, adjacency arcs: 4 each; capacity, flow: 8 each; seven node-sized Int32 arrays (the solver's four, the
  // two a repair allocates, the adjacency start).
  return arcs * (4 + 4 + 8 + 8) + nodeCount * 4 * 7 + 4;
}

// ---------------------------------------------------------------------------------------------------------------
// Max-flow (Dinic), resumable, with warm updates
// ---------------------------------------------------------------------------------------------------------------

export class MaxFlow {
  readonly network: FlowNetwork;
  private readonly level: Int32Array;
  private readonly cursor: Int32Array;
  private readonly queue: Int32Array;
  private readonly path: Int32Array;
  private pathLength = 0;
  private queueHead = 0;
  private queueTail = 0;
  private phase: 'start' | 'bfs' | 'dfs' | 'done' = 'start';
  private cancelled = false;
  private stamp: Int32Array | null = null;
  private parent: Int32Array | null = null;
  private stampValue = 0;

  constructor(network: FlowNetwork) {
    this.network = network;
    this.level = new Int32Array(network.nodeCount);
    this.cursor = new Int32Array(network.nodeCount);
    this.queue = new Int32Array(network.nodeCount);
    this.path = new Int32Array(network.nodeCount);
  }

  get done(): boolean {
    return this.phase === 'done' && !this.cancelled;
  }

  get isCancelled(): boolean {
    return this.cancelled;
  }

  cancel(): void {
    this.cancelled = true;
  }

  /** The flow leaving the source. After `done` it is the value of the maximum flow and of the minimum cut. */
  value(): number {
    const { source, adjacencyStart, adjacencyArcs, flow } = this.network;
    let total = 0;
    for (let i = adjacencyStart[source]; i < adjacencyStart[source + 1]; i += 1) total += flow[adjacencyArcs[i]];
    return total;
  }

  /**
   * Does at most about `maxWork` units of work (arc scans and node visits) and returns whether the flow is
   * maximum. Call again to continue; a cancelled solver does nothing and never reports done.
   */
  step(maxWork: number): boolean {
    if (!Number.isFinite(maxWork) || maxWork < 1)
      throw new RangeError(`the work budget must be at least 1, got ${maxWork}`);
    if (this.cancelled) return false;
    const net = this.network;
    const { head, capacity, flow, adjacencyStart, adjacencyArcs, source, sink, nodeCount } = net;
    const { level, cursor, queue, path } = this;
    let work = 0;
    for (;;) {
      if (this.phase === 'done') return true;
      if (this.phase === 'start') {
        level.fill(-1);
        level[source] = 0;
        queue[0] = source;
        this.queueHead = 0;
        this.queueTail = 1;
        this.phase = 'bfs';
        work += nodeCount;
      }
      if (this.phase === 'bfs') {
        while (this.queueHead < this.queueTail) {
          if (work >= maxWork) return false;
          const u = queue[this.queueHead];
          if (level[sink] >= 0 && level[u] >= level[sink]) {
            this.queueHead = this.queueTail;
            break;
          }
          this.queueHead += 1;
          for (let i = adjacencyStart[u]; i < adjacencyStart[u + 1]; i += 1) {
            work += 1;
            const arc = adjacencyArcs[i];
            const v = head[arc];
            if (level[v] < 0 && capacity[arc] - flow[arc] > 0) {
              level[v] = level[u] + 1;
              queue[this.queueTail] = v;
              this.queueTail += 1;
            }
          }
        }
        if (level[sink] < 0) {
          this.phase = 'done';
          return true;
        }
        for (let node = 0; node < nodeCount; node += 1) cursor[node] = adjacencyStart[node];
        work += nodeCount;
        this.pathLength = 0;
        this.phase = 'dfs';
      }
      for (;;) {
        if (work >= maxWork) return false;
        const u: number = this.pathLength === 0 ? source : head[path[this.pathLength - 1]];
        if (u === sink) {
          let bottleneck = Infinity;
          for (let k = 0; k < this.pathLength; k += 1) {
            const residual = capacity[path[k]] - flow[path[k]];
            if (residual < bottleneck) bottleneck = residual;
          }
          let firstSaturated = -1;
          for (let k = 0; k < this.pathLength; k += 1) {
            const arc = path[k];
            flow[arc] += bottleneck;
            flow[arc ^ 1] -= bottleneck;
            if (firstSaturated < 0 && capacity[arc] - flow[arc] === 0) firstSaturated = k;
          }
          work += this.pathLength;
          this.pathLength = firstSaturated;
          continue;
        }
        let i = cursor[u];
        const end = adjacencyStart[u + 1];
        let advanced = false;
        while (i < end) {
          work += 1;
          const arc = adjacencyArcs[i];
          if (capacity[arc] - flow[arc] > 0 && level[head[arc]] === level[u] + 1) {
            path[this.pathLength] = arc;
            this.pathLength += 1;
            advanced = true;
            break;
          }
          i += 1;
        }
        cursor[u] = i;
        if (advanced) continue;
        if (this.pathLength === 0) {
          this.phase = 'start';
          break;
        }
        this.pathLength -= 1;
        cursor[head[path[this.pathLength] ^ 1]] += 1;
      }
    }
  }

  run(): number {
    while (!this.step(1 << 30)) {
      if (this.cancelled) throw new Error('the solver was cancelled');
    }
    return this.value();
  }

  /**
   * Changes the capacities of one edge and repairs the flow so it is feasible again, then marks the solver to
   * continue from it. Raising a capacity needs no repair. Lowering one below the flow it carries cancels that
   * much flow along the paths that carry it (a cycle through the edge first, then back to the source and on to
   * the sink); the result is a feasible flow, and augmenting any feasible flow ends at a maximum one.
   */
  updateEdge(edge: number, capacity: number, reverseCapacity = 0): void {
    const net = this.network;
    if (!Number.isInteger(edge) || edge < 0 || edge >= net.edgeCount) {
      throw new RangeError(`there is no edge ${edge} in a network of ${net.edgeCount} edges`);
    }
    if (!isWhole(capacity) || !isWhole(reverseCapacity)) {
      throw new RangeError(`capacities must be whole numbers, got ${capacity} and ${reverseCapacity}`);
    }
    const arc = 2 * edge;
    net.capacity[arc] = capacity;
    net.capacity[arc + 1] = reverseCapacity;
    const carried = net.flow[arc];
    if (carried > capacity) {
      net.flow[arc] = capacity;
      net.flow[arc + 1] = -capacity;
      this.repair(net.head[arc + 1], net.head[arc], carried - capacity);
    } else if (carried < -reverseCapacity) {
      net.flow[arc] = -reverseCapacity;
      net.flow[arc + 1] = reverseCapacity;
      this.repair(net.head[arc], net.head[arc + 1], -reverseCapacity - carried);
    }
    this.phase = 'start';
  }

  /** `from` holds `excess` more flow than it passes on and `to` passes on `excess` more than it receives. */
  private repair(from: number, to: number, excess: number): void {
    const { source, sink } = this.network;
    let remaining = excess;
    while (remaining > 0) {
      const cycle = this.findFlowPath(to, from, true);
      if (!cycle) break;
      const amount = Math.min(remaining, this.minFlow(cycle));
      this.cancelAlong(cycle, amount);
      remaining -= amount;
    }
    if (from === source && to === sink) return;
    while (remaining > 0) {
      let back: number[] | null = null;
      let forward: number[] | null = null;
      let amount = remaining;
      if (from !== source) {
        back = this.findFlowPath(from, source, false);
        if (!back) throw new Error('the flow does not trace back to the source');
        amount = Math.min(amount, this.minFlow(back));
      }
      if (to !== sink) {
        forward = this.findFlowPath(to, sink, true);
        if (!forward) throw new Error('the flow does not trace forward to the sink');
        amount = Math.min(amount, this.minFlow(forward));
      }
      if (back) this.cancelAlong(back, amount);
      if (forward) this.cancelAlong(forward, amount);
      remaining -= amount;
    }
  }

  private minFlow(arcs: readonly number[]): number {
    let least = Infinity;
    for (const arc of arcs) least = Math.min(least, this.network.flow[arc]);
    return least;
  }

  private cancelAlong(arcs: readonly number[], amount: number): void {
    const { flow } = this.network;
    for (const arc of arcs) {
      flow[arc] -= amount;
      flow[arc ^ 1] += amount;
    }
  }

  /**
   * A path of arcs that each carry positive flow, from `from` to `target` (`forward`), or from `target` to `from`
   * found by walking against the flow. The arcs are returned in the direction of the flow.
   */
  private findFlowPath(from: number, target: number, forward: boolean): number[] | null {
    const { head, flow, adjacencyStart, adjacencyArcs, nodeCount } = this.network;
    if (!this.stamp || !this.parent) {
      this.stamp = new Int32Array(nodeCount);
      this.parent = new Int32Array(nodeCount);
    }
    const { stamp, parent, queue } = this;
    this.stampValue += 1;
    const mark = this.stampValue;
    stamp[from] = mark;
    queue[0] = from;
    let queueHead = 0;
    let queueTail = 1;
    while (queueHead < queueTail) {
      const x = queue[queueHead];
      queueHead += 1;
      for (let i = adjacencyStart[x]; i < adjacencyStart[x + 1]; i += 1) {
        const arc = adjacencyArcs[i];
        const y = head[arc];
        const carries = forward ? flow[arc] > 0 : flow[arc] < 0;
        if (!carries || stamp[y] === mark) continue;
        stamp[y] = mark;
        parent[y] = forward ? arc : arc ^ 1;
        queue[queueTail] = y;
        queueTail += 1;
        if (y === target) {
          const arcs: number[] = [];
          let node = target;
          while (node !== from) {
            const via = parent[node];
            arcs.push(via);
            node = forward ? head[via ^ 1] : head[via];
          }
          return arcs;
        }
      }
    }
    return null;
  }

  /**
   * The labels of a minimum cut, `1` for the source side. `'minimal'` is the smallest source side: the pixels the
   * source still reaches in the residual graph. `'maximal'` is the largest: everything that cannot reach the sink.
   * Both are the same for every maximum flow, so they are a property of the capacities, not of the solver.
   */
  sourceSide(kind: 'minimal' | 'maximal' = 'minimal'): Uint8Array {
    if (!this.done) throw new Error('the flow is not maximum yet');
    const { head, capacity, flow, adjacencyStart, adjacencyArcs, source, sink, nodeCount } = this.network;
    const seen = new Uint8Array(nodeCount);
    const queue = this.queue;
    if (kind === 'minimal') {
      seen[source] = 1;
      queue[0] = source;
      let queueHead = 0;
      let queueTail = 1;
      while (queueHead < queueTail) {
        const u = queue[queueHead];
        queueHead += 1;
        for (let i = adjacencyStart[u]; i < adjacencyStart[u + 1]; i += 1) {
          const arc = adjacencyArcs[i];
          const v = head[arc];
          if (!seen[v] && capacity[arc] - flow[arc] > 0) {
            seen[v] = 1;
            queue[queueTail] = v;
            queueTail += 1;
          }
        }
      }
      return seen;
    }
    seen[sink] = 1;
    queue[0] = sink;
    let queueHead = 0;
    let queueTail = 1;
    while (queueHead < queueTail) {
      const v = queue[queueHead];
      queueHead += 1;
      for (let i = adjacencyStart[v]; i < adjacencyStart[v + 1]; i += 1) {
        const arc = adjacencyArcs[i];
        const u = head[arc];
        // The arc arc ^ 1 runs from u to v; u can reach the sink through it when it has residual capacity.
        if (!seen[u] && capacity[arc ^ 1] - flow[arc ^ 1] > 0) {
          seen[u] = 1;
          queue[queueTail] = u;
          queueTail += 1;
        }
      }
    }
    const side = new Uint8Array(nodeCount);
    for (let node = 0; node < nodeCount; node += 1) side[node] = seen[node] ? 0 : 1;
    return side;
  }

  /** Throws unless the flow respects every capacity and conserves flow at every node but the source and the sink. */
  verify(): void {
    const { capacity, flow, adjacencyStart, adjacencyArcs, edgeCount, source, sink, nodeCount } = this.network;
    for (let edge = 0; edge < edgeCount; edge += 1) {
      const arc = 2 * edge;
      if (flow[arc] + flow[arc + 1] !== 0) throw new Error(`edge ${edge}: the two arcs disagree about the flow`);
      if (flow[arc] > capacity[arc] || -flow[arc] > capacity[arc + 1]) throw new Error(`edge ${edge}: over capacity`);
    }
    for (let node = 0; node < nodeCount; node += 1) {
      if (node === source || node === sink) continue;
      let balance = 0;
      for (let i = adjacencyStart[node]; i < adjacencyStart[node + 1]; i += 1) balance += flow[adjacencyArcs[i]];
      if (balance !== 0) throw new Error(`node ${node}: flow is not conserved (${balance})`);
    }
  }
}

/** The total capacity of the arcs that run from the source side to the other side. */
export function cutCapacity(network: FlowNetwork, side: ArrayLike<number>): number {
  let total = 0;
  for (let arc = 0; arc < network.edgeCount * 2; arc += 1) {
    if (side[network.head[arc ^ 1]] === 1 && side[network.head[arc]] !== 1) total += network.capacity[arc];
  }
  return total;
}

// ---------------------------------------------------------------------------------------------------------------
// Oracles
// ---------------------------------------------------------------------------------------------------------------

/** Edmonds-Karp on a dense capacity matrix: shares no code with `MaxFlow`. At most 64 nodes. */
export function referenceMaxFlow(nodeCount: number, edges: readonly FlowEdge[], source: number, sink: number): number {
  if (nodeCount > 64) throw new RangeError(`the reference solver is for at most 64 nodes, got ${nodeCount}`);
  const residual: number[][] = Array.from({ length: nodeCount }, () => new Array<number>(nodeCount).fill(0));
  for (const edge of edges) {
    residual[edge.from][edge.to] += edge.capacity;
    residual[edge.to][edge.from] += edge.reverseCapacity ?? 0;
  }
  let total = 0;
  for (;;) {
    const parent = new Array<number>(nodeCount).fill(-1);
    parent[source] = source;
    const queue = [source];
    for (let head = 0; head < queue.length && parent[sink] < 0; head += 1) {
      const u = queue[head];
      for (let v = 0; v < nodeCount; v += 1) {
        if (parent[v] < 0 && residual[u][v] > 0) {
          parent[v] = u;
          queue.push(v);
        }
      }
    }
    if (parent[sink] < 0) return total;
    let bottleneck = Infinity;
    for (let v = sink; v !== source; v = parent[v]) bottleneck = Math.min(bottleneck, residual[parent[v]][v]);
    for (let v = sink; v !== source; v = parent[v]) {
      residual[parent[v]][v] -= bottleneck;
      residual[v][parent[v]] += bottleneck;
    }
    total += bottleneck;
  }
}

export type BruteForceCut = {
  value: number;
  /** The source side shared by every minimum cut, and the union of all of them. */
  minimal: Uint8Array;
  maximal: Uint8Array;
  minimisers: number;
};

/** Every source side of a network of at most 22 nodes; the minimum cut by exhaustion. */
export function bruteForceMinCut(
  nodeCount: number,
  edges: readonly FlowEdge[],
  source: number,
  sink: number
): BruteForceCut {
  if (nodeCount > 22) throw new RangeError(`the enumeration is for at most 22 nodes, got ${nodeCount}`);
  const others: number[] = [];
  for (let node = 0; node < nodeCount; node += 1) if (node !== source && node !== sink) others.push(node);
  let best = Infinity;
  let minimal: Uint8Array | null = null;
  let maximal = new Uint8Array(nodeCount);
  let minimisers = 0;
  const side = new Uint8Array(nodeCount);
  for (let bits = 0; bits < 1 << others.length; bits += 1) {
    side.fill(0);
    side[source] = 1;
    for (let k = 0; k < others.length; k += 1) if ((bits >> k) & 1) side[others[k]] = 1;
    let value = 0;
    for (const edge of edges) {
      if (side[edge.from] === 1 && side[edge.to] === 0) value += edge.capacity;
      if (side[edge.to] === 1 && side[edge.from] === 0) value += edge.reverseCapacity ?? 0;
    }
    if (value < best) {
      best = value;
      minimisers = 0;
      minimal = null;
      maximal = new Uint8Array(nodeCount);
    }
    if (value === best) {
      minimisers += 1;
      if (!minimal) minimal = side.slice();
      else for (let node = 0; node < nodeCount; node += 1) minimal[node] &= side[node];
      for (let node = 0; node < nodeCount; node += 1) maximal[node] |= side[node];
    }
  }
  return { value: best, minimal: minimal ?? new Uint8Array(nodeCount), maximal, minimisers };
}

// ---------------------------------------------------------------------------------------------------------------
// The labelling problem
// ---------------------------------------------------------------------------------------------------------------

/**
 * Minimise `sum of unary + sum of weights of links whose ends differ` over labellings of `nodeCount` nodes, with
 * foreground seeds forced to label 1 and background seeds to label 0. `costBackground[p]` is paid when `p` is
 * labelled 0, `costForeground[p]` when it is labelled 1.
 */
export type GraphProblem = {
  nodeCount: number;
  costBackground: Int32Array;
  costForeground: Int32Array;
  seeds: Uint8Array;
  linkA: Int32Array;
  linkB: Int32Array;
  linkWeight: Int32Array;
};

/** Checks a problem and returns the sum of all its finite costs, which must stay below `HARD_CAPACITY`. */
export function validateProblem(problem: GraphProblem): number {
  const { nodeCount, costBackground, costForeground, seeds, linkA, linkB, linkWeight } = problem;
  if (!Number.isInteger(nodeCount) || nodeCount < 1 || nodeCount > MAX_NODES) {
    throw new RangeError(`a problem has 1 to ${MAX_NODES} nodes, got ${nodeCount}`);
  }
  if (costBackground.length !== nodeCount || costForeground.length !== nodeCount || seeds.length !== nodeCount) {
    throw new RangeError('the costs and the seeds need one entry per node');
  }
  if (linkA.length !== linkB.length || linkA.length !== linkWeight.length) {
    throw new RangeError('every link needs two ends and a weight');
  }
  let total = 0;
  for (let node = 0; node < nodeCount; node += 1) {
    if (costBackground[node] < 0 || costForeground[node] < 0) throw new RangeError(`node ${node} has a negative cost`);
    if (seeds[node] > SEED_BACKGROUND) throw new RangeError(`node ${node} has an unknown seed ${seeds[node]}`);
    total += costBackground[node] + costForeground[node];
  }
  for (let link = 0; link < linkA.length; link += 1) {
    const a = linkA[link];
    const b = linkB[link];
    if (a < 0 || b < 0 || a >= nodeCount || b >= nodeCount || a === b) {
      throw new RangeError(`link ${link} joins ${a} and ${b}, which is not two nodes of ${nodeCount}`);
    }
    if (linkWeight[link] < 0) throw new RangeError(`link ${link} has a negative weight`);
    total += 2 * linkWeight[link];
  }
  if (total >= HARD_CAPACITY) throw new RangeError('the costs are too large for the seeds to stay hard');
  return total;
}

/** The energy of a labelling and how many seeds it breaks. */
export function energyOf(problem: GraphProblem, labels: ArrayLike<number>): { energy: number; violations: number } {
  let energy = 0;
  let violations = 0;
  for (let node = 0; node < problem.nodeCount; node += 1) {
    energy += labels[node] === 1 ? problem.costForeground[node] : problem.costBackground[node];
    if (problem.seeds[node] === SEED_FOREGROUND && labels[node] !== 1) violations += 1;
    if (problem.seeds[node] === SEED_BACKGROUND && labels[node] === 1) violations += 1;
  }
  for (let link = 0; link < problem.linkA.length; link += 1) {
    if (labels[problem.linkA[link]] !== labels[problem.linkB[link]]) energy += problem.linkWeight[link];
  }
  return { energy, violations };
}

export type BruteForceLabelling = { energy: number; minimal: Uint8Array; maximal: Uint8Array; minimisers: number };

/** Every labelling of at most 22 nodes that keeps the seeds; the lowest energy by exhaustion. */
export function bruteForceLabelling(problem: GraphProblem): BruteForceLabelling {
  validateProblem(problem);
  const n = problem.nodeCount;
  if (n > 22) throw new RangeError(`the enumeration is for at most 22 nodes, got ${n}`);
  let best = Infinity;
  let minimal: Uint8Array | null = null;
  let maximal = new Uint8Array(n);
  let minimisers = 0;
  const labels = new Uint8Array(n);
  for (let bits = 0; bits < 1 << n; bits += 1) {
    for (let node = 0; node < n; node += 1) labels[node] = (bits >> node) & 1;
    const { energy, violations } = energyOf(problem, labels);
    if (violations > 0) continue;
    if (energy < best) {
      best = energy;
      minimisers = 0;
      minimal = null;
      maximal = new Uint8Array(n);
    }
    if (energy === best) {
      minimisers += 1;
      if (!minimal) minimal = labels.slice();
      else for (let node = 0; node < n; node += 1) minimal[node] &= labels[node];
      for (let node = 0; node < n; node += 1) maximal[node] |= labels[node];
    }
  }
  return { energy: best, minimal: minimal ?? new Uint8Array(n), maximal, minimisers };
}

/**
 * The network of a problem: pixel `p` is node `p`, the source is `nodeCount` and the sink `nodeCount + 1`.
 * Edge `p` joins the source to `p` (capacity `costBackground`, plus `HARD_CAPACITY` for a foreground seed),
 * edge `nodeCount + p` joins `p` to the sink (`costForeground`, plus `HARD_CAPACITY` for a background seed) and
 * edge `2 * nodeCount + k` is link `k`, with its weight both ways. A node on the sink side is labelled 0.
 */
export function buildNetwork(problem: GraphProblem): FlowNetwork {
  validateProblem(problem);
  const n = problem.nodeCount;
  const builder = new FlowNetworkBuilder(n + 2, n, n + 1, 2 * n + problem.linkA.length);
  for (let node = 0; node < n; node += 1) builder.addEdge(n, node, sourceCapacity(problem, node));
  for (let node = 0; node < n; node += 1) builder.addEdge(node, n + 1, sinkCapacity(problem, node));
  for (let link = 0; link < problem.linkA.length; link += 1) {
    builder.addEdge(problem.linkA[link], problem.linkB[link], problem.linkWeight[link], problem.linkWeight[link]);
  }
  return builder.build();
}

function sourceCapacity(problem: GraphProblem, node: number): number {
  return problem.costBackground[node] + (problem.seeds[node] === SEED_FOREGROUND ? HARD_CAPACITY : 0);
}

function sinkCapacity(problem: GraphProblem, node: number): number {
  return problem.costForeground[node] + (problem.seeds[node] === SEED_BACKGROUND ? HARD_CAPACITY : 0);
}

export function problemWorkspaceBytes(nodeCount: number, linkCount: number): number {
  // The network, plus the problem's arrays (two Int32 costs and a seed byte per node, three Int32 per link), the
  // solver's copy of the per-node part, and the builder's edge lists, which exist until the network is built.
  const edges = 2 * nodeCount + linkCount;
  return flowWorkspaceBytes(nodeCount + 2, edges) + nodeCount * 18 + linkCount * 12 + edges * 24;
}

/** A problem and its solver, which can be run in bounded steps and updated while keeping the flow. */
export class GraphCutSolver {
  readonly problem: GraphProblem;
  readonly flow: MaxFlow;
  private finiteTotal: number;

  /**
   * Copies the parts of `problem` that updates change (the costs and the seeds), so later updates never reach the
   * caller's arrays. The links are never changed by an update and are shared, not copied, to save their memory:
   * the caller must not edit them while the solver exists.
   */
  constructor(problem: GraphProblem) {
    this.finiteTotal = validateProblem(problem);
    this.problem = {
      ...problem,
      costBackground: problem.costBackground.slice(),
      costForeground: problem.costForeground.slice(),
      seeds: problem.seeds.slice(),
    };
    this.flow = new MaxFlow(buildNetwork(this.problem));
  }

  get done(): boolean {
    return this.flow.done;
  }

  step(maxWork: number): boolean {
    return this.flow.step(maxWork);
  }

  run(): number {
    return this.flow.run();
  }

  cancel(): void {
    this.flow.cancel();
  }

  /** Changes what labelling `node` costs, keeping the flow. */
  setUnary(node: number, costBackground: number, costForeground: number): void {
    this.checkNode(node);
    if (!isWhole(costBackground) || !isWhole(costForeground)) {
      throw new RangeError(`costs must be whole numbers, got ${costBackground} and ${costForeground}`);
    }
    const total =
      this.finiteTotal -
      this.problem.costBackground[node] -
      this.problem.costForeground[node] +
      costBackground +
      costForeground;
    if (total >= HARD_CAPACITY || costBackground > 2 ** 31 - 1 || costForeground > 2 ** 31 - 1) {
      throw new RangeError('the costs are too large for the seeds to stay hard');
    }
    this.finiteTotal = total;
    this.problem.costBackground[node] = costBackground;
    this.problem.costForeground[node] = costForeground;
    this.refresh(node);
  }

  /** Forces `node` to a label, or releases it, keeping the flow. */
  setSeed(node: number, seed: number): void {
    this.checkNode(node);
    if (seed !== SEED_NONE && seed !== SEED_FOREGROUND && seed !== SEED_BACKGROUND) {
      throw new RangeError(`a seed is 0, 1 or 2, got ${seed}`);
    }
    this.problem.seeds[node] = seed;
    this.refresh(node);
  }

  private checkNode(node: number): void {
    if (!Number.isInteger(node) || node < 0 || node >= this.problem.nodeCount) {
      throw new RangeError(`there is no node ${node} in a problem of ${this.problem.nodeCount}`);
    }
  }

  private refresh(node: number): void {
    const n = this.problem.nodeCount;
    this.flow.updateEdge(node, sourceCapacity(this.problem, node));
    this.flow.updateEdge(n + node, sinkCapacity(this.problem, node));
  }

  /** The labels of the minimum cut (1 = foreground), once the flow is maximum. */
  labels(tie: 'minimal' | 'maximal' = 'minimal'): Uint8Array {
    return this.flow.sourceSide(tie).subarray(0, this.problem.nodeCount).slice();
  }
}

export type Solution = { labels: Uint8Array; flowValue: number; energy: number };

/** Solves a problem to the end and returns the canonical labelling, the flow value and the energy. */
export function solveProblem(problem: GraphProblem, tie: 'minimal' | 'maximal' = 'minimal'): Solution {
  const solver = new GraphCutSolver(problem);
  const flowValue = solver.run();
  const labels = solver.labels(tie);
  const { energy, violations } = energyOf(problem, labels);
  if (violations > 0 || flowValue >= HARD_CAPACITY) throw new Error('the cut breaks a hard constraint');
  return { labels, flowValue, energy };
}

// ---------------------------------------------------------------------------------------------------------------
// Cost model
// ---------------------------------------------------------------------------------------------------------------

/** `floor(a / b)` for whole numbers well inside 2^53, exact because the quotient is never within 2^-30 of a whole. */
function floorDiv(a: number, b: number): number {
  return Math.floor(a / b);
}

function squaredDistance(data: ArrayLike<number>, i: number, j: number): number {
  const dr = data[i] - data[j];
  const dg = data[i + 1] - data[j + 1];
  const db = data[i + 2] - data[j + 2];
  const da = data[i + 3] - data[j + 3];
  return dr * dr + dg * dg + db * db + da * da;
}

export type Colour = readonly [number, number, number, number];

/**
 * At most `MAX_SAMPLES` colours standing for a set: the distinct colours, sorted, when there are few enough;
 * otherwise each colour is cut to fewer and fewer bits per channel until the groups are few enough, and every
 * group is represented by the floor of its mean. A function of the set of colours, not of their order.
 */
export function reduceSamples(colours: readonly Colour[]): Colour[] {
  const key = (colour: Colour, shift: number) =>
    (((colour[0] >> shift) * 256 + (colour[1] >> shift)) * 256 + (colour[2] >> shift)) * 256 + (colour[3] >> shift);
  const distinct = new Map<number, Colour>();
  for (const colour of colours) distinct.set(key(colour, 0), colour);
  if (distinct.size <= MAX_SAMPLES)
    return [...distinct.entries()].sort((p, q) => p[0] - q[0]).map(([, colour]) => colour);
  for (let shift = 1; shift <= 7; shift += 1) {
    const groups = new Map<number, { sum: number[]; count: number }>();
    for (const colour of distinct.values()) {
      const k = key(colour, shift);
      const group = groups.get(k) ?? { sum: [0, 0, 0, 0], count: 0 };
      for (let c = 0; c < 4; c += 1) group.sum[c] += colour[c];
      group.count += 1;
      groups.set(k, group);
    }
    if (groups.size <= MAX_SAMPLES) {
      return [...groups.entries()]
        .sort((p, q) => p[0] - q[0])
        .map(([, g]): Colour => [
          Math.floor(g.sum[0] / g.count),
          Math.floor(g.sum[1] / g.count),
          Math.floor(g.sum[2] / g.count),
          Math.floor(g.sum[3] / g.count),
        ]);
    }
  }
  throw new Error('unreachable: one bit per channel gives at most 16 groups');
}

export type CostParams = {
  /** The legacy Quick Selection slider, 0 to 100. */
  tolerance?: number;
  /** The most a link can cost, 1 to `MAX_SCALE`. */
  smoothness?: number;
  /** The most the data term of a pixel can cost, 1 to `MAX_SCALE`. */
  unaryScale?: number;
  neighbourhood?: 4 | 8;
};

export type ResolvedCostParams = Required<CostParams>;

export function resolveCostParams(params: CostParams = {}): ResolvedCostParams {
  const resolved = {
    tolerance: params.tolerance ?? DEFAULT_TOLERANCE,
    smoothness: params.smoothness ?? DEFAULT_SMOOTHNESS,
    unaryScale: params.unaryScale ?? DEFAULT_UNARY_SCALE,
    neighbourhood: params.neighbourhood ?? 8,
  };
  if (!Number.isFinite(resolved.tolerance))
    throw new RangeError(`the tolerance must be finite, got ${resolved.tolerance}`);
  resolved.tolerance = Math.min(100, Math.max(0, resolved.tolerance));
  for (const name of ['smoothness', 'unaryScale'] as const) {
    if (!Number.isInteger(resolved[name]) || resolved[name] < 1 || resolved[name] > MAX_SCALE) {
      throw new RangeError(`${name} must be a whole number from 1 to ${MAX_SCALE}, got ${resolved[name]}`);
    }
  }
  if (resolved.neighbourhood !== 4 && resolved.neighbourhood !== 8) {
    throw new RangeError(`the neighbourhood is 4 or 8, got ${resolved.neighbourhood}`);
  }
  return resolved;
}

/** The squared colour distance at which a pixel is as likely foreground as background, from the legacy slider. */
export function toleranceSquared(tolerance: number): number {
  const distance = (Math.min(100, Math.max(0, tolerance)) / 100) * MAX_COLOUR_DISTANCE;
  return Math.max(1, Math.round(distance * distance));
}

function checkImage(image: ImageRgba): void {
  if (!Number.isInteger(image.width) || !Number.isInteger(image.height) || image.width < 1 || image.height < 1) {
    throw new RangeError(`the image needs a positive whole size, got ${image.width} by ${image.height}`);
  }
  if (image.data.length < image.width * image.height * 4)
    throw new RangeError('the image has fewer bytes than its size needs');
}

function checkWindow(image: ImageRgba, window: Rect): void {
  const whole = [window.x, window.y, window.width, window.height].every((v) => Number.isInteger(v));
  if (!whole || window.width < 1 || window.height < 1 || window.x < 0 || window.y < 0) {
    throw new RangeError('the window needs a positive whole size inside the image');
  }
  if (window.x + window.width > image.width || window.y + window.height > image.height) {
    throw new RangeError('the window reaches outside the image');
  }
}

export type SelectionProblem = {
  problem: GraphProblem;
  window: Rect;
  /** Window pixels that carry a foreground seed, in row-major order. */
  foregroundPixels: Int32Array;
  edgeScale: number;
};

/**
 * Builds the labelling problem for a window of an image: the data term from the seed colours, the links from the
 * colour step between neighbours, the seeds as constraints. Seed points are floored, those outside the window are
 * dropped, and a pixel that is both a foreground and a background seed is refused.
 */
export function buildSelectionProblem(
  image: ImageRgba,
  window: Rect,
  foregroundSeeds: readonly Point[],
  backgroundSeeds: readonly Point[],
  params: CostParams = {}
): SelectionProblem {
  checkImage(image);
  checkWindow(image, window);
  const cost = resolveCostParams(params);
  const { width, height } = window;
  const n = width * height;
  if (n > MAX_NODES) throw new RangeError(`a window of ${n} pixels is over the limit of ${MAX_NODES}`);
  const seeds = new Uint8Array(n);
  const place = (points: readonly Point[], seed: number) => {
    for (const point of points) {
      const x = Math.floor(point.x) - window.x;
      const y = Math.floor(point.y) - window.y;
      if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x >= width || y >= height) continue;
      const index = y * width + x;
      if (seeds[index] !== SEED_NONE && seeds[index] !== seed) {
        throw new RangeError(`pixel ${x + window.x},${y + window.y} is both a foreground and a background seed`);
      }
      seeds[index] = seed;
    }
  };
  place(foregroundSeeds, SEED_FOREGROUND);
  place(backgroundSeeds, SEED_BACKGROUND);
  const data = image.data;
  const sampleOf = (index: number): Colour => {
    const x = index % width;
    const y = (index - x) / width;
    const at = ((window.y + y) * image.width + window.x + x) * 4;
    return [data[at], data[at + 1], data[at + 2], data[at + 3]];
  };
  const foreground: Colour[] = [];
  const background: Colour[] = [];
  const seedPixels: number[] = [];
  for (let index = 0; index < n; index += 1) {
    if (seeds[index] === SEED_FOREGROUND) {
      foreground.push(sampleOf(index));
      seedPixels.push(index);
    } else if (seeds[index] === SEED_BACKGROUND) {
      background.push(sampleOf(index));
    }
  }
  const foregroundSamples = reduceSamples(foreground);
  const backgroundSamples = reduceSamples(background);
  const fallback = toleranceSquared(cost.tolerance);
  const stride = image.width * 4;
  const origin = (window.y * image.width + window.x) * 4;

  const costBackground = new Int32Array(n);
  const costForeground = new Int32Array(n);
  if (foregroundSamples.length > 0) {
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const at = origin + y * stride + x * 4;
        let df = Infinity;
        for (const sample of foregroundSamples) df = Math.min(df, squaredColour(data, at, sample));
        let db = backgroundSamples.length > 0 ? Infinity : fallback;
        for (const sample of backgroundSamples) db = Math.min(db, squaredColour(data, at, sample));
        const total = db + df;
        const index = y * width + x;
        costBackground[index] = total === 0 ? floorDiv(cost.unaryScale, 2) : floorDiv(cost.unaryScale * db, total);
        costForeground[index] = cost.unaryScale - costBackground[index];
      }
    }
  }

  // The scale of an edge: twice the mean squared step between horizontal and vertical neighbours.
  let stepSum = 0;
  let stepCount = 0;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const here = origin + y * stride + x * 4;
      if (x + 1 < width) {
        stepSum += squaredDistance(data, here, here + 4);
        stepCount += 1;
      }
      if (y + 1 < height) {
        stepSum += squaredDistance(data, here, here + stride);
        stepCount += 1;
      }
    }
  }
  const edgeScale = Math.max(MIN_EDGE_SCALE, 2 * (stepCount > 0 ? floorDiv(stepSum, stepCount) : 0));
  const straight = (width - 1) * height + width * (height - 1);
  const diagonal = cost.neighbourhood === 8 ? 2 * (width - 1) * (height - 1) : 0;
  const linkCount = straight + diagonal;
  const linkA = new Int32Array(linkCount);
  const linkB = new Int32Array(linkCount);
  const linkWeight = new Int32Array(linkCount);
  let link = 0;
  const addLink = (from: number, to: number, atFrom: number, atTo: number, isDiagonal: boolean) => {
    const d2 = squaredDistance(data, atFrom, atTo);
    let weight = Math.max(1, floorDiv(cost.smoothness * edgeScale, edgeScale + d2));
    if (isDiagonal) weight = Math.max(1, floorDiv(weight * DIAGONAL_NUMERATOR, DIAGONAL_DENOMINATOR));
    linkA[link] = from;
    linkB[link] = to;
    linkWeight[link] = weight;
    link += 1;
  };
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = y * width + x;
      const here = origin + y * stride + x * 4;
      if (x + 1 < width) addLink(index, index + 1, here, here + 4, false);
      if (y + 1 < height) addLink(index, index + width, here, here + stride, false);
      if (cost.neighbourhood === 8 && y + 1 < height) {
        if (x + 1 < width) addLink(index, index + width + 1, here, here + stride + 4, true);
        if (x > 0) addLink(index, index + width - 1, here, here + stride - 4, true);
      }
    }
  }
  return {
    problem: { nodeCount: n, costBackground, costForeground, seeds, linkA, linkB, linkWeight },
    window,
    foregroundPixels: Int32Array.from(seedPixels),
    edgeScale,
  };
}

function squaredColour(data: ArrayLike<number>, at: number, sample: Colour): number {
  const dr = data[at] - sample[0];
  const dg = data[at + 1] - sample[1];
  const db = data[at + 2] - sample[2];
  const da = data[at + 3] - sample[3];
  return dr * dr + dg * dg + db * db + da * da;
}

// ---------------------------------------------------------------------------------------------------------------
// Contraction: coarse segmentation
// ---------------------------------------------------------------------------------------------------------------

export type Contraction = {
  problem: GraphProblem;
  /** The group of every original node, after groups that held both kinds of seed were split into single nodes. */
  groupOf: Int32Array;
  groupCount: number;
};

/**
 * The problem whose nodes are groups of nodes. A labelling of it is a labelling of the original that is constant on
 * every group, with the same energy, so its minimum is the best such labelling. A group that holds both a
 * foreground and a background seed cannot be constant, so its members become groups of their own.
 */
export function contractProblem(problem: GraphProblem, groupOf: ArrayLike<number>, groupCount: number): Contraction {
  validateProblem(problem);
  const n = problem.nodeCount;
  if (!Number.isInteger(groupCount) || groupCount < 1) {
    throw new RangeError(`the group count must be a positive whole number, got ${groupCount}`);
  }
  if (groupOf.length !== n) throw new RangeError('every node needs a group');
  for (let node = 0; node < n; node += 1) {
    const group = groupOf[node];
    if (!Number.isInteger(group) || group < 0 || group >= groupCount) throw new RangeError(`node ${node} has no group`);
  }
  const hasForeground = new Uint8Array(groupCount);
  const hasBackground = new Uint8Array(groupCount);
  for (let node = 0; node < n; node += 1) {
    if (problem.seeds[node] === SEED_FOREGROUND) hasForeground[groupOf[node]] = 1;
    if (problem.seeds[node] === SEED_BACKGROUND) hasBackground[groupOf[node]] = 1;
  }
  const refined = new Int32Array(n);
  let count = groupCount;
  for (let node = 0; node < n; node += 1) {
    const group = groupOf[node];
    if (hasForeground[group] && hasBackground[group]) {
      refined[node] = count;
      count += 1;
    } else {
      refined[node] = group;
    }
  }
  // Drop groups that lost every member to the split, so the ids stay dense.
  const used = new Int32Array(count).fill(-1);
  let dense = 0;
  for (let node = 0; node < n; node += 1) {
    if (used[refined[node]] < 0) {
      used[refined[node]] = dense;
      dense += 1;
    }
  }
  const finalGroup = new Int32Array(n);
  for (let node = 0; node < n; node += 1) finalGroup[node] = used[refined[node]];
  const costBackground = new Float64Array(dense);
  const costForeground = new Float64Array(dense);
  const seeds = new Uint8Array(dense);
  for (let node = 0; node < n; node += 1) {
    const group = finalGroup[node];
    costBackground[group] += problem.costBackground[node];
    costForeground[group] += problem.costForeground[node];
    if (problem.seeds[node] !== SEED_NONE) seeds[group] = problem.seeds[node];
  }
  const weights = new Map<number, number>();
  for (let link = 0; link < problem.linkA.length; link += 1) {
    const ga = finalGroup[problem.linkA[link]];
    const gb = finalGroup[problem.linkB[link]];
    if (ga === gb) continue;
    const key = ga < gb ? ga * dense + gb : gb * dense + ga;
    weights.set(key, (weights.get(key) ?? 0) + problem.linkWeight[link]);
  }
  const keys = [...weights.keys()].sort((p, q) => p - q);
  const linkA = new Int32Array(keys.length);
  const linkB = new Int32Array(keys.length);
  const linkWeight = new Int32Array(keys.length);
  for (let group = 0; group < dense; group += 1) {
    if (costBackground[group] > 2 ** 31 - 1 || costForeground[group] > 2 ** 31 - 1) {
      throw new RangeError('a group costs more than a whole number of 31 bits');
    }
  }
  keys.forEach((key, k) => {
    const weight = weights.get(key)!;
    if (weight > 2 ** 31 - 1) throw new RangeError('a group link is too heavy');
    linkA[k] = Math.floor(key / dense);
    linkB[k] = key % dense;
    linkWeight[k] = weight;
  });
  return {
    problem: {
      nodeCount: dense,
      costBackground: Int32Array.from(costBackground),
      costForeground: Int32Array.from(costForeground),
      seeds,
      linkA,
      linkB,
      linkWeight,
    },
    groupOf: finalGroup,
    groupCount: dense,
  };
}

/** The labels of the original nodes given the labels of the groups. */
export function expandLabels(contraction: Contraction, groupLabels: ArrayLike<number>): Uint8Array {
  const out = new Uint8Array(contraction.groupOf.length);
  for (let node = 0; node < out.length; node += 1) out[node] = groupLabels[contraction.groupOf[node]] === 1 ? 1 : 0;
  return out;
}

/** Square blocks of `size` pixels, the last row and column of blocks smaller if the size does not divide. */
export function blockGroups(width: number, height: number, size: number): { groupOf: Int32Array; groupCount: number } {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    throw new RangeError(`the size must be positive and whole, got ${width} by ${height}`);
  }
  if (!Number.isInteger(size) || size < 1)
    throw new RangeError(`a block is a positive whole number of pixels, got ${size}`);
  const across = Math.ceil(width / size);
  const groupOf = new Int32Array(width * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) groupOf[y * width + x] = Math.floor(y / size) * across + Math.floor(x / size);
  }
  return { groupOf, groupCount: across * Math.ceil(height / size) };
}

export type SlicOptions = {
  /** About how many groups; the grid step is the whole number nearest `sqrt(area / count)`. */
  count: number;
  /** Weight of position against colour; larger is squarer. */
  compactness?: number;
  iterations?: number;
};

/**
 * A small integer SLIC (simple linear iterative clustering): centres on a grid, every pixel joins the nearest
 * centre in the 2S by 2S box around that centre's starting place by `colour^2 * S^2 + compactness^2 * position^2`,
 * and the centres move to the mean of their pixels. No floating point, no connectivity step: a group may be in
 * two pieces, which does not matter to a labelling that is constant on it. Ties go to the lower centre.
 */
export function slicGroups(
  image: ImageRgba,
  window: Rect,
  options: SlicOptions
): { groupOf: Int32Array; groupCount: number } {
  checkImage(image);
  checkWindow(image, window);
  const { count } = options;
  const compactness = options.compactness ?? 10;
  const iterations = options.iterations ?? 4;
  if (!Number.isInteger(count) || count < 1)
    throw new RangeError(`the group count must be a positive whole number, got ${count}`);
  if (!Number.isInteger(compactness) || compactness < 0)
    throw new RangeError(`the compactness must be whole, got ${compactness}`);
  if (!Number.isInteger(iterations) || iterations < 0)
    throw new RangeError(`the iterations must be whole, got ${iterations}`);
  const { width, height } = window;
  const step = Math.max(1, Math.round(Math.sqrt((width * height) / count)));
  const across = Math.ceil(width / step);
  const down = Math.ceil(height / step);
  const centres = across * down;
  const homeX = new Int32Array(centres);
  const homeY = new Int32Array(centres);
  const cx = new Int32Array(centres);
  const cy = new Int32Array(centres);
  const colour = new Int32Array(centres * 4);
  const data = image.data;
  const at = (x: number, y: number) => ((window.y + y) * image.width + window.x + x) * 4;
  for (let j = 0; j < down; j += 1) {
    for (let i = 0; i < across; i += 1) {
      const k = j * across + i;
      homeX[k] = Math.min(width - 1, i * step + (step >> 1));
      homeY[k] = Math.min(height - 1, j * step + (step >> 1));
      cx[k] = homeX[k];
      cy[k] = homeY[k];
      for (let c = 0; c < 4; c += 1) colour[k * 4 + c] = data[at(homeX[k], homeY[k]) + c];
    }
  }
  const assign = new Int32Array(width * height).fill(-1);
  const best = new Float64Array(width * height);
  const m2 = compactness * compactness;
  for (let round = 0; round <= iterations; round += 1) {
    best.fill(Infinity);
    for (let k = 0; k < centres; k += 1) {
      const x0 = Math.max(0, homeX[k] - step);
      const x1 = Math.min(width - 1, homeX[k] + step);
      const y0 = Math.max(0, homeY[k] - step);
      const y1 = Math.min(height - 1, homeY[k] + step);
      for (let y = y0; y <= y1; y += 1) {
        for (let x = x0; x <= x1; x += 1) {
          const p = at(x, y);
          const dr = data[p] - colour[k * 4];
          const dg = data[p + 1] - colour[k * 4 + 1];
          const db = data[p + 2] - colour[k * 4 + 2];
          const da = data[p + 3] - colour[k * 4 + 3];
          const dx = x - cx[k];
          const dy = y - cy[k];
          const distance = (dr * dr + dg * dg + db * db + da * da) * step * step + m2 * (dx * dx + dy * dy);
          const index = y * width + x;
          if (distance < best[index]) {
            best[index] = distance;
            assign[index] = k;
          }
        }
      }
    }
    if (round === iterations) break;
    const sum = new Float64Array(centres * 6);
    const members = new Int32Array(centres);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const k = assign[y * width + x];
        const p = at(x, y);
        sum[k * 6] += data[p];
        sum[k * 6 + 1] += data[p + 1];
        sum[k * 6 + 2] += data[p + 2];
        sum[k * 6 + 3] += data[p + 3];
        sum[k * 6 + 4] += x;
        sum[k * 6 + 5] += y;
        members[k] += 1;
      }
    }
    for (let k = 0; k < centres; k += 1) {
      if (members[k] === 0) continue;
      for (let c = 0; c < 4; c += 1) colour[k * 4 + c] = Math.floor(sum[k * 6 + c] / members[k]);
      cx[k] = Math.floor(sum[k * 6 + 4] / members[k]);
      cy[k] = Math.floor(sum[k * 6 + 5] / members[k]);
    }
  }
  const dense = new Int32Array(centres).fill(-1);
  let groupCount = 0;
  const groupOf = new Int32Array(width * height);
  for (let index = 0; index < groupOf.length; index += 1) {
    const k = assign[index];
    if (dense[k] < 0) dense[k] = -2;
  }
  for (let k = 0; k < centres; k += 1) {
    if (dense[k] === -2) {
      dense[k] = groupCount;
      groupCount += 1;
    }
  }
  for (let index = 0; index < groupOf.length; index += 1) groupOf[index] = dense[assign[index]];
  return { groupOf, groupCount };
}

// ---------------------------------------------------------------------------------------------------------------
// The generator
// ---------------------------------------------------------------------------------------------------------------

export type Coarsening = { kind: 'blocks'; size: number } | { kind: 'slic'; count: number; compactness?: number };

export type GraphCutRequest = {
  /** The caller's number for the source the image was read from; a reply for another one is never published. */
  revision: number;
  seeds: readonly Point[];
  backgroundSeeds?: readonly Point[];
  tolerance?: number;
  smoothness?: number;
  unaryScale?: number;
  neighbourhood?: 4 | 8;
  /** Pixels added on every side of the seeds' bounding box. */
  margin?: number;
  maxArea?: number;
  /** The memory the caller has reserved; a problem that needs more is refused up front. */
  maxBytes?: number;
  coarsening?: Coarsening;
};

export type GraphCutFallback = {
  kind: 'fallback';
  reason: 'window-too-large' | 'over-memory-budget';
  window: Rect;
};

export type GraphCutEmpty = { kind: 'empty'; reason: 'no-seed-in-image' };

export type GraphCutRegion = {
  kind: 'region';
  window: Rect;
  /** 1 inside the selection, window-sized. */
  mask: Uint8Array;
  selectedCount: number;
  /** Pixels the cut labelled foreground that were dropped because no seed reaches them. */
  disconnectedCount: number;
  /** The minimum energy and the flow value of the problem that was solved (groups, when coarsened). */
  energy: number;
  nodeCount: number;
  /** For each side of the window: whether the selection touches it where the window ends inside the image. */
  clipped: { left: boolean; top: boolean; right: boolean; bottom: boolean };
};

export type GraphCutResult = GraphCutFallback | GraphCutEmpty | GraphCutRegion;

/** Every field of the request, so two requests have the same key only when they ask for the same thing. */
export function graphCutKey(request: GraphCutRequest): string {
  const points = (list: readonly Point[] | undefined) => (list ?? []).map((p) => `${p.x},${p.y}`).join(';');
  const coarse = request.coarsening
    ? request.coarsening.kind === 'blocks'
      ? `b${request.coarsening.size}`
      : `s${request.coarsening.count}/${request.coarsening.compactness ?? null}`
    : null;
  return [
    COST_MODEL,
    request.revision,
    request.tolerance ?? null,
    request.smoothness ?? null,
    request.unaryScale ?? null,
    request.neighbourhood ?? null,
    request.margin ?? null,
    request.maxArea ?? null,
    request.maxBytes ?? null,
    coarse,
    points(request.seeds),
    points(request.backgroundSeeds),
  ].join('|');
}

/** The window for a set of seeds: their bounding box padded by `margin`, clipped to the image. Null when no seed is in the image. */
export function planSelectionWindow(
  size: { width: number; height: number },
  seeds: readonly Point[],
  margin: number
): Rect | null {
  if (!Number.isInteger(margin) || margin < 0) throw new RangeError(`the margin must be a whole number, got ${margin}`);
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const seed of seeds) {
    const x = Math.floor(seed.x);
    const y = Math.floor(seed.y);
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x >= size.width || y >= size.height) continue;
    left = Math.min(left, x);
    top = Math.min(top, y);
    right = Math.max(right, x);
    bottom = Math.max(bottom, y);
  }
  if (left === Infinity) return null;
  const x0 = Math.max(0, left - margin);
  const y0 = Math.max(0, top - margin);
  const x1 = Math.min(size.width - 1, right + margin);
  const y1 = Math.min(size.height - 1, bottom + margin);
  return { x: x0, y: y0, width: x1 - x0 + 1, height: y1 - y0 + 1 };
}

/** The 4-connected foreground pixels reachable from `starts`, as the legacy fill grows. */
export function keepConnected(
  labels: Uint8Array,
  width: number,
  height: number,
  starts: ArrayLike<number>
): { kept: Uint8Array; keptCount: number } {
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 1 ||
    height < 1 ||
    labels.length !== width * height
  ) {
    throw new RangeError(`${labels.length} labels are not a ${width} by ${height} window`);
  }
  const kept = new Uint8Array(labels.length);
  const queue = new Int32Array(labels.length);
  let tail = 0;
  for (let k = 0; k < starts.length; k += 1) {
    const start = starts[k];
    if (labels[start] === 1 && !kept[start]) {
      kept[start] = 1;
      queue[tail] = start;
      tail += 1;
    }
  }
  for (let head = 0; head < tail; head += 1) {
    const index = queue[head];
    const x = index % width;
    for (let side = 0; side < 4; side += 1) {
      let next = -1;
      if (side === 0 && x > 0) next = index - 1;
      else if (side === 1 && x < width - 1) next = index + 1;
      else if (side === 2 && index >= width) next = index - width;
      else if (side === 3 && index + width < labels.length) next = index + width;
      if (next >= 0 && labels[next] === 1 && !kept[next]) {
        kept[next] = 1;
        queue[tail] = next;
        tail += 1;
      }
    }
  }
  return { kept, keptCount: tail };
}

/**
 * One request as a job that runs in bounded steps. It builds the problem when it is made (bounded by the area and
 * memory limits, which are checked first), `step` advances the flow, `cancel` stops it, and `finish(liveKey)`
 * returns the result only if the job ran to the end, was not cancelled and `liveKey` is its own key.
 */
export class GraphCutJob {
  readonly key: string;
  private readonly image: ImageRgba;
  private readonly early: GraphCutResult | null;
  private readonly selection: SelectionProblem | null = null;
  private readonly contraction: Contraction | null = null;
  private readonly solver: GraphCutSolver | null = null;
  private stopped = false;

  constructor(image: ImageRgba, request: GraphCutRequest) {
    checkImage(image);
    if (!Number.isFinite(request.revision))
      throw new RangeError(`the revision must be a number, got ${request.revision}`);
    const margin = request.margin ?? DEFAULT_MARGIN;
    const maxArea = request.maxArea ?? DEFAULT_MAX_AREA;
    if (!Number.isInteger(maxArea) || maxArea < 1 || maxArea > MAX_NODES) {
      throw new RangeError(`the largest window area must be a whole number from 1 to ${MAX_NODES}, got ${maxArea}`);
    }
    if (request.maxBytes !== undefined && !(request.maxBytes >= 0)) {
      throw new RangeError(`the memory limit must not be negative, got ${request.maxBytes}`);
    }
    resolveCostParams(request);
    this.key = graphCutKey(request);
    this.image = image;
    const window = planSelectionWindow(image, request.seeds, margin);
    if (!window) {
      this.early = { kind: 'empty', reason: 'no-seed-in-image' };
      return;
    }
    const area = window.width * window.height;
    if (area > maxArea) {
      this.early = { kind: 'fallback', reason: 'window-too-large', window };
      return;
    }
    const links = request.neighbourhood === 4 ? 2 * area : 4 * area;
    if (request.maxBytes !== undefined && problemWorkspaceBytes(area, links) > request.maxBytes) {
      this.early = { kind: 'fallback', reason: 'over-memory-budget', window };
      return;
    }
    this.early = null;
    this.selection = buildSelectionProblem(image, window, request.seeds, request.backgroundSeeds ?? [], request);
    let problem = this.selection.problem;
    if (request.coarsening) {
      const grouping =
        request.coarsening.kind === 'blocks'
          ? blockGroups(window.width, window.height, request.coarsening.size)
          : slicGroups(image, window, { count: request.coarsening.count, compactness: request.coarsening.compactness });
      this.contraction = contractProblem(problem, grouping.groupOf, grouping.groupCount);
      problem = this.contraction.problem;
    }
    this.solver = new GraphCutSolver(problem);
  }

  get done(): boolean {
    return this.early !== null || (this.solver?.done ?? false);
  }

  get cancelled(): boolean {
    return this.stopped;
  }

  step(maxWork: number): boolean {
    if (this.stopped) return false;
    if (this.early) return true;
    return this.solver!.step(maxWork);
  }

  cancel(): void {
    this.stopped = true;
    this.solver?.cancel();
  }

  finish(liveKey: string): GraphCutResult | null {
    if (this.stopped || !this.done || liveKey !== this.key) return null;
    if (this.early) return this.early;
    const selection = this.selection!;
    const solver = this.solver!;
    const window = selection.window;
    let labels = solver.labels('minimal');
    if (this.contraction) labels = expandLabels(this.contraction, labels);
    const flowValue = solver.flow.value();
    const connected = keepConnected(labels, window.width, window.height, selection.foregroundPixels);
    let total = 0;
    for (let index = 0; index < labels.length; index += 1) total += labels[index];
    const selectedCount = connected.keptCount;
    const clipped = { left: false, top: false, right: false, bottom: false };
    for (let y = 0; y < window.height; y += 1) {
      for (let x = 0; x < window.width; x += 1) {
        if (!connected.kept[y * window.width + x]) continue;
        if (x === 0 && window.x > 0) clipped.left = true;
        if (y === 0 && window.y > 0) clipped.top = true;
        if (x === window.width - 1 && window.x + window.width < this.image.width) clipped.right = true;
        if (y === window.height - 1 && window.y + window.height < this.image.height) clipped.bottom = true;
      }
    }
    return {
      kind: 'region',
      window,
      mask: connected.kept,
      selectedCount,
      disconnectedCount: total - selectedCount,
      energy: flowValue,
      nodeCount: solver.problem.nodeCount,
      clipped,
    };
  }
}

/** Runs a request to the end. */
export function selectRegion(image: ImageRgba, request: GraphCutRequest): GraphCutResult {
  const job = new GraphCutJob(image, request);
  while (!job.step(1 << 20));
  return job.finish(job.key)!;
}
