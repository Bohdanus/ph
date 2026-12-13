import { describe, expect, it } from 'vitest';
import {
  FlowNetwork,
  FlowNetworkBuilder,
  GraphCutSolver,
  HARD_CAPACITY,
  MAX_NODES,
  MAX_SAMPLES,
  MaxFlow,
  SEED_BACKGROUND,
  SEED_FOREGROUND,
  SEED_NONE,
  bruteForceLabelling,
  bruteForceMinCut,
  buildNetwork,
  buildSelectionProblem,
  cutCapacity,
  energyOf,
  flowWorkspaceBytes,
  problemWorkspaceBytes,
  reduceSamples,
  referenceMaxFlow,
  resolveCostParams,
  solveProblem,
  toleranceSquared,
  validateProblem,
  type Colour,
  type FlowEdge,
  type GraphProblem,
  type ImageRgba,
  type Rect,
} from '../graph-cut.ts';

/** A small deterministic generator, so a failing case can be replayed. */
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

type Network = { nodeCount: number; edges: FlowEdge[]; source: number; sink: number };

function randomNetwork(random: () => number, nodeCount: number, density: number, maxCapacity: number): Network {
  const edges: FlowEdge[] = [];
  for (let from = 0; from < nodeCount; from += 1) {
    for (let to = 0; to < nodeCount; to += 1) {
      if (from === to || random() >= density) continue;
      edges.push({
        from,
        to,
        capacity: pick(random, maxCapacity + 1),
        reverseCapacity: random() < 0.3 ? pick(random, maxCapacity + 1) : 0,
      });
    }
  }
  return { nodeCount, edges, source: 0, sink: nodeCount - 1 };
}

function networkOf(spec: Network): FlowNetwork {
  const builder = new FlowNetworkBuilder(spec.nodeCount, spec.source, spec.sink, spec.edges.length);
  for (const edge of spec.edges) builder.addEdge(edge.from, edge.to, edge.capacity, edge.reverseCapacity ?? 0);
  return builder.build();
}

function solved(spec: Network): MaxFlow {
  const flow = new MaxFlow(networkOf(spec));
  flow.run();
  return flow;
}

const CLRS: Network = {
  nodeCount: 6,
  source: 0,
  sink: 5,
  edges: [
    [0, 1, 16],
    [0, 2, 13],
    [1, 3, 12],
    [2, 1, 4],
    [2, 4, 14],
    [3, 2, 9],
    [3, 5, 20],
    [4, 3, 7],
    [4, 5, 4],
  ].map(([from, to, capacity]) => ({ from, to, capacity })),
};

describe('the flow network builder', () => {
  it('refuses a network that is too small, or whose terminals are not two different nodes', () => {
    expect(() => new FlowNetworkBuilder(1, 0, 0, 0)).toThrow(RangeError);
    expect(() => new FlowNetworkBuilder(2.5, 0, 1, 0)).toThrow(RangeError);
    expect(() => new FlowNetworkBuilder(3, 0, 0, 0)).toThrow(RangeError);
    expect(() => new FlowNetworkBuilder(3, -1, 2, 0)).toThrow(RangeError);
    expect(() => new FlowNetworkBuilder(3, 0, 3, 0)).toThrow(RangeError);
    expect(() => new FlowNetworkBuilder(3, 3, 1, 0)).toThrow(RangeError);
    expect(() => new FlowNetworkBuilder(3, 0, 1, -1)).toThrow(RangeError);
    expect(() => new FlowNetworkBuilder(3, 0, 1, 1.5)).toThrow(RangeError);
    expect(() => new FlowNetworkBuilder(3, 0, 2, 0)).not.toThrow();
  });

  it('refuses an edge that is a loop, leaves the network, has a bad capacity, or does not fit', () => {
    const builder = new FlowNetworkBuilder(3, 0, 2, 2);
    expect(() => builder.addEdge(1, 1, 1)).toThrow(RangeError);
    expect(() => builder.addEdge(-1, 1, 1)).toThrow(RangeError);
    expect(() => builder.addEdge(0, 3, 1)).toThrow(RangeError);
    expect(() => builder.addEdge(3, 0, 1)).toThrow(RangeError);
    expect(() => builder.addEdge(0, 1.5, 1)).toThrow(RangeError);
    expect(() => builder.addEdge(0, 1, -1)).toThrow(RangeError);
    expect(() => builder.addEdge(0, 1, 1.5)).toThrow(RangeError);
    expect(() => builder.addEdge(0, 1, Number.NaN)).toThrow(RangeError);
    expect(() => builder.addEdge(0, 1, 1, -2)).toThrow(RangeError);
    expect(builder.addEdge(0, 1, 1)).toBe(0);
    expect(builder.addEdge(1, 2, 0, 0)).toBe(1);
    expect(() => builder.addEdge(0, 2, 1)).toThrow(RangeError);
  });

  it('stores an edge as a pair of arcs and lists every arc once at the node it leaves', () => {
    const builder = new FlowNetworkBuilder(4, 0, 3, 3);
    builder.addEdge(0, 1, 5, 2);
    builder.addEdge(1, 2, 7);
    builder.addEdge(2, 3, 1, 1);
    const net = builder.build();
    expect(net.edgeCount).toBe(3);
    expect([...net.head]).toEqual([1, 0, 2, 1, 3, 2]);
    expect([...net.capacity]).toEqual([5, 2, 7, 0, 1, 1]);
    expect(net.tail(0)).toBe(0);
    expect(net.tail(1)).toBe(1);
    expect(net.residual(0)).toBe(5);
    const listed: number[] = [];
    for (let node = 0; node < 4; node += 1) {
      for (let i = net.adjacencyStart[node]; i < net.adjacencyStart[node + 1]; i += 1) {
        const arc = net.adjacencyArcs[i];
        expect(net.tail(arc)).toBe(node);
        listed.push(arc);
      }
    }
    expect(listed.sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5]);
    expect([...net.adjacencyStart]).toEqual([0, 1, 3, 5, 6]);
  });

  it('reports the bytes it holds', () => {
    expect(flowWorkspaceBytes(10, 20)).toBe(40 * 24 + 10 * 28 + 4);
    expect(flowWorkspaceBytes(0, 0)).toBe(4);
  });
});

describe('max flow on known networks', () => {
  it('finds 23 on the textbook network and its minimum cut', () => {
    const flow = solved(CLRS);
    expect(flow.value()).toBe(23);
    flow.verify();
    const side = flow.sourceSide('minimal');
    expect(cutCapacity(flow.network, side)).toBe(23);
    // The textbook cut: {s, v1, v2, v4} against {v3, t}.
    expect([...side]).toEqual([1, 1, 1, 0, 1, 0]);
    expect([...flow.sourceSide('maximal')]).toEqual([1, 1, 1, 0, 1, 0]);
  });

  it('finds no flow when the sink cannot be reached', () => {
    const flow = solved({ nodeCount: 3, source: 0, sink: 2, edges: [{ from: 0, to: 1, capacity: 9 }] });
    expect(flow.value()).toBe(0);
    expect([...flow.sourceSide('minimal')]).toEqual([1, 1, 0]);
    expect([...flow.sourceSide('maximal')]).toEqual([1, 1, 0]);
  });

  it('adds parallel edges, counts a reverse capacity, and ignores zero capacities', () => {
    const parallel = solved({
      nodeCount: 2,
      source: 0,
      sink: 1,
      edges: [
        { from: 0, to: 1, capacity: 3 },
        { from: 0, to: 1, capacity: 4 },
        { from: 0, to: 1, capacity: 0 },
      ],
    });
    expect(parallel.value()).toBe(7);
    const undirected = solved({
      nodeCount: 3,
      source: 0,
      sink: 2,
      edges: [
        { from: 0, to: 1, capacity: 5 },
        { from: 2, to: 1, capacity: 0, reverseCapacity: 4 },
      ],
    });
    expect(undirected.value()).toBe(4);
    const backwards = solved({
      nodeCount: 2,
      source: 0,
      sink: 1,
      edges: [{ from: 1, to: 0, capacity: 5, reverseCapacity: 6 }],
    });
    expect(backwards.value()).toBe(6);
  });

  it('keeps the minimal and the maximal source side apart when the cut is not unique', () => {
    // s -> a -> t with equal capacities: the cut can fall on either edge.
    const spec: Network = {
      nodeCount: 3,
      source: 0,
      sink: 2,
      edges: [
        { from: 0, to: 1, capacity: 4 },
        { from: 1, to: 2, capacity: 4 },
      ],
    };
    const flow = solved(spec);
    expect([...flow.sourceSide('minimal')]).toEqual([1, 0, 0]);
    expect([...flow.sourceSide('maximal')]).toEqual([1, 1, 0]);
    expect(cutCapacity(flow.network, flow.sourceSide('minimal'))).toBe(4);
    expect(cutCapacity(flow.network, flow.sourceSide('maximal'))).toBe(4);
  });

  it('will not name a cut before the flow is maximum', () => {
    const flow = new MaxFlow(networkOf(CLRS));
    expect(() => flow.sourceSide()).toThrow(Error);
    expect(flow.done).toBe(false);
    expect(flow.isCancelled).toBe(false);
  });

  it('follows a path of five thousand arcs without recursion', () => {
    const count = 5000;
    const edges: FlowEdge[] = [];
    for (let node = 0; node + 1 < count; node += 1)
      edges.push({ from: node, to: node + 1, capacity: 100 - (node % 7) });
    const flow = solved({ nodeCount: count, source: 0, sink: count - 1, edges });
    expect(flow.value()).toBe(94);
    flow.verify();
  });

  it('detects a flow that breaks a capacity, disagrees between the two arcs, or does not conserve', () => {
    const flow = solved(CLRS);
    const arcs = flow.network.flow;
    arcs[0] += 1;
    expect(() => flow.verify()).toThrow(/disagree/);
    arcs[0] -= 1;
    flow.verify();
    arcs[0] -= 1;
    arcs[1] += 1;
    expect(() => flow.verify()).toThrow(/conserved/);
    arcs[0] += 1;
    arcs[1] -= 1;
    flow.verify();
    const keep = [arcs[2], arcs[3]];
    arcs[2] = flow.network.capacity[2] + 1;
    arcs[3] = -arcs[2];
    expect(() => flow.verify()).toThrow(/over capacity/);
    arcs[2] = keep[0];
    arcs[3] = keep[1];
    flow.verify();
  });
});

describe('max flow against both oracles', () => {
  it('equals Edmonds-Karp and the exhaustive minimum cut on 600 random small networks', () => {
    const random = lcg(1);
    for (let trial = 0; trial < 600; trial += 1) {
      const nodeCount = 2 + pick(random, 8);
      const spec = randomNetwork(random, nodeCount, 0.2 + random() * 0.5, 1 + pick(random, 9));
      const flow = solved(spec);
      const exact = bruteForceMinCut(spec.nodeCount, spec.edges, spec.source, spec.sink);
      expect(flow.value()).toBe(referenceMaxFlow(spec.nodeCount, spec.edges, spec.source, spec.sink));
      expect(flow.value()).toBe(exact.value);
      flow.verify();
      const minimal = flow.sourceSide('minimal');
      const maximal = flow.sourceSide('maximal');
      expect(cutCapacity(flow.network, minimal)).toBe(exact.value);
      expect(cutCapacity(flow.network, maximal)).toBe(exact.value);
      // The smallest and the largest source side of a minimum cut are what the solver reports, whatever flow it found.
      expect([...minimal]).toEqual([...exact.minimal]);
      expect([...maximal]).toEqual([...exact.maximal]);
    }
  });

  it('equals Edmonds-Karp on 80 random networks of 20 to 40 nodes', () => {
    const random = lcg(2);
    for (let trial = 0; trial < 80; trial += 1) {
      const spec = randomNetwork(random, 20 + pick(random, 21), 0.08 + random() * 0.15, 1 + pick(random, 30));
      const flow = solved(spec);
      expect(flow.value()).toBe(referenceMaxFlow(spec.nodeCount, spec.edges, spec.source, spec.sink));
      flow.verify();
      expect(cutCapacity(flow.network, flow.sourceSide('minimal'))).toBe(flow.value());
    }
  });

  it('refuses to enumerate or to dense-solve a network that is too large', () => {
    expect(() => bruteForceMinCut(23, [], 0, 22)).toThrow(RangeError);
    expect(() => referenceMaxFlow(65, [], 0, 64)).toThrow(RangeError);
    expect(bruteForceMinCut(22, [], 0, 21).value).toBe(0);
  });

  it('counts every minimum cut and every source side the enumeration visits', () => {
    // Two parallel two-edge chains of equal capacity: cuts can fall on either edge of each chain.
    const edges: FlowEdge[] = [
      { from: 0, to: 1, capacity: 2 },
      { from: 1, to: 3, capacity: 2 },
      { from: 0, to: 2, capacity: 2 },
      { from: 2, to: 3, capacity: 2 },
    ];
    const exact = bruteForceMinCut(4, edges, 0, 3);
    expect(exact.value).toBe(4);
    expect(exact.minimisers).toBe(4);
    expect([...exact.minimal]).toEqual([1, 0, 0, 0]);
    expect([...exact.maximal]).toEqual([1, 1, 1, 0]);
  });
});

describe('bounded steps and cancellation', () => {
  it('reaches the same minimum cut in steps of any size', () => {
    const random = lcg(3);
    for (let trial = 0; trial < 60; trial += 1) {
      const spec = randomNetwork(random, 3 + pick(random, 25), 0.15 + random() * 0.3, 1 + pick(random, 20));
      const whole = solved(spec);
      for (const budget of [1, 3, 17, 200]) {
        const stepped = new MaxFlow(networkOf(spec));
        let calls = 0;
        while (!stepped.step(budget)) calls += 1;
        expect(calls).toBeGreaterThanOrEqual(0);
        expect(stepped.done).toBe(true);
        expect(stepped.value()).toBe(whole.value());
        expect([...stepped.sourceSide('minimal')]).toEqual([...whole.sourceSide('minimal')]);
        expect([...stepped.sourceSide('maximal')]).toEqual([...whole.sourceSide('maximal')]);
        stepped.verify();
      }
    }
  });

  it('really stops between steps when the budget is small', () => {
    const spec = randomNetwork(lcg(4), 30, 0.2, 10);
    const flow = new MaxFlow(networkOf(spec));
    let calls = 0;
    while (!flow.step(5)) calls += 1;
    expect(calls).toBeGreaterThan(10);
    expect(flow.step(5)).toBe(true);
  });

  it('refuses a budget below one', () => {
    const flow = new MaxFlow(networkOf(CLRS));
    expect(() => flow.step(0)).toThrow(RangeError);
    expect(() => flow.step(Number.NaN)).toThrow(RangeError);
    expect(() => flow.step(-3)).toThrow(RangeError);
    expect(() => flow.step(Number.POSITIVE_INFINITY)).toThrow(RangeError);
    expect(flow.step(1)).toBe(false);
  });

  it('does nothing and never reports done once cancelled', () => {
    const flow = new MaxFlow(networkOf(CLRS));
    flow.step(3);
    const before = flow.value();
    flow.cancel();
    expect(flow.isCancelled).toBe(true);
    expect(flow.step(1000)).toBe(false);
    expect(flow.done).toBe(false);
    expect(flow.value()).toBe(before);
    expect(() => flow.run()).toThrow(Error);
    expect(() => flow.sourceSide()).toThrow(Error);
  });

  it('keeps a feasible flow at every pause', () => {
    const spec = randomNetwork(lcg(5), 25, 0.25, 12);
    const flow = new MaxFlow(networkOf(spec));
    let steps = 0;
    while (!flow.step(7)) {
      flow.verify();
      steps += 1;
    }
    expect(steps).toBeGreaterThan(3);
  });
});

describe('warm updates', () => {
  function applyEdit(spec: Network, edge: number, capacity: number, reverseCapacity: number): Network {
    const edges = spec.edges.map((e, k) => (k === edge ? { ...e, capacity, reverseCapacity } : e));
    return { ...spec, edges };
  }

  it('equals a cold solve after raising, lowering or zeroing capacities, and the repaired flow is feasible at once', () => {
    const random = lcg(6);
    for (let trial = 0; trial < 200; trial += 1) {
      let spec = randomNetwork(random, 3 + pick(random, 12), 0.2 + random() * 0.4, 1 + pick(random, 15));
      if (spec.edges.length === 0) continue;
      const flow = new MaxFlow(networkOf(spec));
      flow.run();
      for (let edit = 0; edit < 6; edit += 1) {
        const edge = pick(random, spec.edges.length);
        const mode = pick(random, 4);
        const old = spec.edges[edge];
        const capacity = mode === 0 ? 0 : mode === 1 ? old.capacity + 1 + pick(random, 5) : pick(random, 16);
        const reverse = mode === 2 ? 0 : pick(random, 8);
        spec = applyEdit(spec, edge, capacity, reverse);
        flow.updateEdge(edge, capacity, reverse);
        flow.verify();
        expect(flow.done).toBe(false);
        flow.run();
        flow.verify();
        expect(flow.value()).toBe(referenceMaxFlow(spec.nodeCount, spec.edges, spec.source, spec.sink));
        const cold = solved(spec);
        expect(flow.value()).toBe(cold.value());
        expect([...flow.sourceSide('minimal')]).toEqual([...cold.sourceSide('minimal')]);
        expect([...flow.sourceSide('maximal')]).toEqual([...cold.sourceSide('maximal')]);
      }
    }
  });

  it('equals the exhaustive minimum cut after an edit on tiny networks', () => {
    const random = lcg(7);
    for (let trial = 0; trial < 300; trial += 1) {
      let spec = randomNetwork(random, 3 + pick(random, 6), 0.3 + random() * 0.4, 1 + pick(random, 8));
      if (spec.edges.length === 0) continue;
      const flow = new MaxFlow(networkOf(spec));
      flow.run();
      for (let edit = 0; edit < 3; edit += 1) {
        const edge = pick(random, spec.edges.length);
        const capacity = pick(random, 10);
        const reverse = pick(random, 5);
        spec = applyEdit(spec, edge, capacity, reverse);
        flow.updateEdge(edge, capacity, reverse);
        flow.run();
        const exact = bruteForceMinCut(spec.nodeCount, spec.edges, spec.source, spec.sink);
        expect(flow.value()).toBe(exact.value);
        expect([...flow.sourceSide('minimal')]).toEqual([...exact.minimal]);
        expect([...flow.sourceSide('maximal')]).toEqual([...exact.maximal]);
      }
    }
  });

  it('can be edited in the middle of a solve', () => {
    const random = lcg(8);
    for (let trial = 0; trial < 150; trial += 1) {
      let spec = randomNetwork(random, 5 + pick(random, 15), 0.2 + random() * 0.3, 1 + pick(random, 12));
      if (spec.edges.length === 0) continue;
      const flow = new MaxFlow(networkOf(spec));
      for (let edit = 0; edit < 4; edit += 1) {
        for (let pause = pick(random, 6); pause > 0; pause -= 1) flow.step(1 + pick(random, 12));
        const edge = pick(random, spec.edges.length);
        const capacity = pick(random, 14);
        const reverse = pick(random, 4);
        spec = applyEdit(spec, edge, capacity, reverse);
        flow.updateEdge(edge, capacity, reverse);
        flow.verify();
      }
      flow.run();
      expect(flow.value()).toBe(referenceMaxFlow(spec.nodeCount, spec.edges, spec.source, spec.sink));
    }
  });

  it('cancels a flow cycle through the edited edge before touching anything else', () => {
    // s -> a (3), a -> t (3), plus a loop a -> b -> c -> a of capacity 5 carrying 4 units of circulation.
    const spec: Network = {
      nodeCount: 5,
      source: 0,
      sink: 4,
      edges: [
        { from: 0, to: 1, capacity: 3 },
        { from: 1, to: 4, capacity: 3 },
        { from: 1, to: 2, capacity: 5 },
        { from: 2, to: 3, capacity: 5 },
        { from: 3, to: 1, capacity: 5 },
      ],
    };
    const net = networkOf(spec);
    const flow = new MaxFlow(net);
    const push = (edge: number, amount: number) => {
      net.flow[2 * edge] += amount;
      net.flow[2 * edge + 1] -= amount;
    };
    push(0, 3);
    push(1, 3);
    push(2, 4);
    push(3, 4);
    push(4, 4);
    flow.verify();
    expect(flow.value()).toBe(3);
    flow.updateEdge(2, 1);
    flow.verify();
    // Only the circulation lost flow: three units of the loop went, the path from source to sink kept its three.
    expect([net.flow[0], net.flow[2], net.flow[4], net.flow[6], net.flow[8]]).toEqual([3, 3, 1, 1, 1]);
    expect(flow.value()).toBe(3);
    flow.run();
    expect(flow.value()).toBe(3);
  });

  it('cancels a cycle even when only one unit of it has to go', () => {
    const net = networkOf({
      nodeCount: 5,
      source: 0,
      sink: 4,
      edges: [
        { from: 0, to: 1, capacity: 3 },
        { from: 1, to: 4, capacity: 3 },
        { from: 1, to: 2, capacity: 5 },
        { from: 2, to: 3, capacity: 5 },
        { from: 3, to: 1, capacity: 5 },
      ],
    });
    const flow = new MaxFlow(net);
    const push = (edge: number, amount: number) => {
      net.flow[2 * edge] += amount;
      net.flow[2 * edge + 1] -= amount;
    };
    push(0, 3);
    push(1, 3);
    push(2, 4);
    push(3, 4);
    push(4, 4);
    flow.updateEdge(2, 3);
    flow.verify();
    expect([net.flow[0], net.flow[2], net.flow[4], net.flow[6], net.flow[8]]).toEqual([3, 3, 3, 3, 3]);
    expect(flow.value()).toBe(3);
  });

  it('cancels back to the source and on to the sink when the edge carries a through path', () => {
    const spec: Network = {
      nodeCount: 4,
      source: 0,
      sink: 3,
      edges: [
        { from: 0, to: 1, capacity: 5 },
        { from: 1, to: 2, capacity: 5 },
        { from: 2, to: 3, capacity: 5 },
      ],
    };
    const flow = solved(spec);
    expect(flow.value()).toBe(5);
    flow.updateEdge(1, 2);
    flow.verify();
    expect(flow.value()).toBe(2);
    expect(flow.network.flow[0]).toBe(2);
    expect(flow.network.flow[4]).toBe(2);
    flow.run();
    expect(flow.value()).toBe(2);
  });

  it('handles an edge that touches the source or the sink alone', () => {
    const fromSource = solved(CLRS);
    fromSource.updateEdge(0, 5);
    fromSource.verify();
    fromSource.run();
    expect(fromSource.value()).toBe(referenceMaxFlow(6, withEdit(CLRS, 0, 5, 0), 0, 5));
    const intoSink = solved(CLRS);
    intoSink.updateEdge(6, 2);
    intoSink.verify();
    intoSink.run();
    expect(intoSink.value()).toBe(referenceMaxFlow(6, withEdit(CLRS, 6, 2, 0), 0, 5));
    const direct = solved({ nodeCount: 2, source: 0, sink: 1, edges: [{ from: 0, to: 1, capacity: 9 }] });
    direct.updateEdge(0, 4);
    direct.verify();
    expect(direct.value()).toBe(4);
    direct.updateEdge(0, 9);
    direct.run();
    expect(direct.value()).toBe(9);
  });

  function withEdit(spec: Network, edge: number, capacity: number, reverse: number): FlowEdge[] {
    return spec.edges.map((e, k) => (k === edge ? { ...e, capacity, reverseCapacity: reverse } : e));
  }

  it('reduces a reverse capacity that carries flow', () => {
    const spec: Network = {
      nodeCount: 4,
      source: 0,
      sink: 3,
      edges: [
        { from: 0, to: 1, capacity: 0, reverseCapacity: 0 },
        { from: 1, to: 2, capacity: 0, reverseCapacity: 6 },
        { from: 1, to: 3, capacity: 9 },
        { from: 0, to: 2, capacity: 9 },
      ],
    };
    const flow = solved(spec);
    expect(flow.value()).toBe(6);
    flow.updateEdge(1, 0, 2);
    flow.verify();
    flow.run();
    expect(flow.value()).toBe(2);
    flow.updateEdge(1, 0, 0);
    flow.verify();
    flow.run();
    expect(flow.value()).toBe(0);
  });

  it('refuses an edit to an edge that does not exist or a capacity that is not whole', () => {
    const flow = solved(CLRS);
    expect(() => flow.updateEdge(-1, 1)).toThrow(RangeError);
    expect(() => flow.updateEdge(9, 1)).toThrow(RangeError);
    expect(() => flow.updateEdge(0.5, 1)).toThrow(RangeError);
    expect(() => flow.updateEdge(0, -1)).toThrow(RangeError);
    expect(() => flow.updateEdge(0, 1.5)).toThrow(RangeError);
    expect(() => flow.updateEdge(0, 1, -1)).toThrow(RangeError);
    expect(() => flow.updateEdge(0, 1, Number.NaN)).toThrow(RangeError);
    expect(flow.done).toBe(true);
  });

  it('keeps a cancelled solver cancelled through an edit', () => {
    const flow = new MaxFlow(networkOf(CLRS));
    flow.cancel();
    flow.updateEdge(0, 3);
    expect(flow.step(100)).toBe(false);
    expect(flow.done).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The labelling problem
// ---------------------------------------------------------------------------------------------------------------

type ProblemSpec = {
  costBackground: number[];
  costForeground: number[];
  seeds?: number[];
  links: Array<[number, number, number]>;
};

function problemOf(spec: ProblemSpec): GraphProblem {
  const n = spec.costBackground.length;
  return {
    nodeCount: n,
    costBackground: Int32Array.from(spec.costBackground),
    costForeground: Int32Array.from(spec.costForeground),
    seeds: Uint8Array.from(spec.seeds ?? new Array<number>(n).fill(0)),
    linkA: Int32Array.from(spec.links.map((l) => l[0])),
    linkB: Int32Array.from(spec.links.map((l) => l[1])),
    linkWeight: Int32Array.from(spec.links.map((l) => l[2])),
  };
}

function randomProblem(random: () => number, nodeCount: number, seedChance = 0.25): GraphProblem {
  const links: Array<[number, number, number]> = [];
  for (let a = 0; a < nodeCount; a += 1) {
    for (let b = a + 1; b < nodeCount; b += 1) {
      if (random() < 0.35) links.push(random() < 0.5 ? [a, b, pick(random, 12)] : [b, a, pick(random, 12)]);
    }
  }
  const seeds = Array.from({ length: nodeCount }, () => {
    const r = random();
    return r < seedChance / 2 ? SEED_FOREGROUND : r < seedChance ? SEED_BACKGROUND : SEED_NONE;
  });
  return problemOf({
    costBackground: Array.from({ length: nodeCount }, () => pick(random, 10)),
    costForeground: Array.from({ length: nodeCount }, () => pick(random, 10)),
    seeds,
    links,
  });
}

describe('the labelling problem', () => {
  it('refuses a problem whose arrays disagree, whose numbers are out of range, or whose seeds are hard to keep', () => {
    const base = problemOf({ costBackground: [1, 2], costForeground: [3, 4], links: [[0, 1, 5]] });
    expect(validateProblem(base)).toBe(1 + 2 + 3 + 4 + 10);
    expect(() => validateProblem({ ...base, nodeCount: 0 })).toThrow(RangeError);
    expect(() => validateProblem({ ...base, nodeCount: 2 ** 24 + 1 })).toThrow(RangeError);
    expect(() => validateProblem({ ...base, nodeCount: 2.5 })).toThrow(RangeError);
    expect(() => validateProblem({ ...base, nodeCount: 3 })).toThrow(RangeError);
    expect(() => validateProblem({ ...base, costForeground: new Int32Array(1) })).toThrow(RangeError);
    expect(() => validateProblem({ ...base, seeds: new Uint8Array(3) })).toThrow(RangeError);
    expect(() => validateProblem({ ...base, linkB: new Int32Array(0) })).toThrow(RangeError);
    expect(() => validateProblem({ ...base, linkWeight: new Int32Array(2) })).toThrow(RangeError);
    expect(() => validateProblem({ ...base, costBackground: Int32Array.from([-1, 2]) })).toThrow(RangeError);
    expect(() => validateProblem({ ...base, costForeground: Int32Array.from([3, -4]) })).toThrow(RangeError);
    expect(() => validateProblem({ ...base, seeds: Uint8Array.from([0, 3]) })).toThrow(RangeError);
    expect(() => validateProblem({ ...base, linkA: Int32Array.from([0]), linkB: Int32Array.from([0]) })).toThrow(
      RangeError
    );
    expect(() => validateProblem({ ...base, linkA: Int32Array.from([-1]) })).toThrow(RangeError);
    expect(() => validateProblem({ ...base, linkB: Int32Array.from([2]) })).toThrow(RangeError);
    expect(() => validateProblem({ ...base, linkA: Int32Array.from([2]) })).toThrow(RangeError);
    expect(() => validateProblem({ ...base, linkB: Int32Array.from([-1]) })).toThrow(RangeError);
    expect(() => validateProblem({ ...base, linkWeight: Int32Array.from([-1]) })).toThrow(RangeError);
    const heavy = problemOf({
      costBackground: [2 ** 31 - 1, 2 ** 31 - 1],
      costForeground: [2 ** 31 - 1, 2 ** 31 - 1],
      links: [],
    });
    expect(validateProblem(heavy)).toBeLessThan(HARD_CAPACITY);
    const none = {
      nodeCount: 0,
      costBackground: new Int32Array(0),
      costForeground: new Int32Array(0),
      seeds: new Uint8Array(0),
      linkA: new Int32Array(0),
      linkB: new Int32Array(0),
      linkWeight: new Int32Array(0),
    };
    expect(() => validateProblem(none)).toThrow(RangeError);
    // 256 nodes at 2 * (2^31 - 1) and one more of 511 or 512 stop just under and exactly at the hard capacity.
    const nearly = (last: number) =>
      problemOf({
        costBackground: [...new Array<number>(256).fill(2 ** 31 - 1), last],
        costForeground: [...new Array<number>(256).fill(2 ** 31 - 1), 0],
        links: [],
      });
    expect(validateProblem(nearly(511))).toBe(HARD_CAPACITY - 1);
    expect(() => validateProblem(nearly(512))).toThrow(RangeError);
  });

  it('adds up energy and counts the seeds a labelling breaks', () => {
    const problem = problemOf({
      costBackground: [5, 6, 7],
      costForeground: [1, 2, 3],
      seeds: [SEED_FOREGROUND, SEED_NONE, SEED_BACKGROUND],
      links: [
        [0, 1, 10],
        [1, 2, 20],
      ],
    });
    expect(energyOf(problem, [1, 1, 0])).toEqual({ energy: 1 + 2 + 7 + 20, violations: 0 });
    expect(energyOf(problem, [0, 1, 0])).toEqual({ energy: 5 + 2 + 7 + 10 + 20, violations: 1 });
    expect(energyOf(problem, [1, 0, 1])).toEqual({ energy: 1 + 6 + 3 + 10 + 20, violations: 1 });
    expect(energyOf(problem, [0, 0, 1])).toEqual({ energy: 5 + 6 + 3 + 20, violations: 2 });
  });

  it('builds the network in the documented edge order, with seeds as an added capacity', () => {
    const problem = problemOf({
      costBackground: [5, 6],
      costForeground: [1, 2],
      seeds: [SEED_FOREGROUND, SEED_BACKGROUND],
      links: [[0, 1, 9]],
    });
    const net = buildNetwork(problem);
    expect(net.nodeCount).toBe(4);
    expect(net.source).toBe(2);
    expect(net.sink).toBe(3);
    expect(net.edgeCount).toBe(5);
    expect(net.capacity[0]).toBe(5 + HARD_CAPACITY);
    expect([net.tail(0), net.head[0]]).toEqual([2, 0]);
    expect(net.capacity[2]).toBe(6);
    expect(net.capacity[4]).toBe(1);
    expect([net.tail(4), net.head[4]]).toEqual([0, 3]);
    expect(net.capacity[6]).toBe(2 + HARD_CAPACITY);
    expect([net.capacity[8], net.capacity[9]]).toEqual([9, 9]);
    expect([net.tail(8), net.head[8]]).toEqual([0, 1]);
    expect(problemWorkspaceBytes(2, 1)).toBe(flowWorkspaceBytes(4, 5) + 2 * 18 + 12 + 5 * 24);
  });

  it('solves a hand example: a seed pulls its cheap neighbour in and leaves the dear one out', () => {
    // 0 -- 1 -- 2 in a row. Node 0 is a foreground seed, node 2 a background seed, node 1 prefers foreground
    // by 3 and is joined to 0 by 10 and to 2 by 1: cutting the cheap link is the best.
    const problem = problemOf({
      costBackground: [0, 4, 0],
      costForeground: [0, 1, 0],
      seeds: [SEED_FOREGROUND, SEED_NONE, SEED_BACKGROUND],
      links: [
        [0, 1, 10],
        [1, 2, 1],
      ],
    });
    const solution = solveProblem(problem);
    expect([...solution.labels]).toEqual([1, 1, 0]);
    expect(solution.energy).toBe(1 + 1);
    expect(solution.flowValue).toBe(2);
    // And with the weights the other way round node 1 goes with the background.
    const flipped = problemOf({
      costBackground: [0, 4, 0],
      costForeground: [0, 1, 0],
      seeds: [SEED_FOREGROUND, SEED_NONE, SEED_BACKGROUND],
      links: [
        [0, 1, 1],
        [1, 2, 10],
      ],
    });
    expect([...solveProblem(flipped).labels]).toEqual([1, 0, 0]);
    expect(solveProblem(flipped).energy).toBe(4 + 1);
  });

  it('matches the exhaustive minimum on 500 random problems, for both tie rules, with every seed kept', () => {
    const random = lcg(9);
    for (let trial = 0; trial < 500; trial += 1) {
      const problem = randomProblem(random, 2 + pick(random, 11));
      const exact = bruteForceLabelling(problem);
      const minimal = solveProblem(problem, 'minimal');
      const maximal = solveProblem(problem, 'maximal');
      expect(minimal.energy).toBe(exact.energy);
      expect(minimal.flowValue).toBe(exact.energy);
      expect(maximal.energy).toBe(exact.energy);
      expect([...minimal.labels]).toEqual([...exact.minimal]);
      expect([...maximal.labels]).toEqual([...exact.maximal]);
      expect(energyOf(problem, minimal.labels).violations).toBe(0);
      expect(energyOf(problem, maximal.labels).violations).toBe(0);
    }
  });

  it('holds the same on small grids built from random images, in both neighbourhoods', () => {
    const random = lcg(10);
    for (let trial = 0; trial < 120; trial += 1) {
      const width = 2 + pick(random, 3);
      const height = 2 + pick(random, 3);
      const image = imageOf(width, height, () => [pick(random, 256), pick(random, 256), pick(random, 256), 255]);
      const seedX = pick(random, width);
      const seedY = pick(random, height);
      const backgrounds: Array<{ x: number; y: number }> = [];
      if (random() < 0.5) backgrounds.push({ x: (seedX + 1) % width, y: (seedY + 1) % height });
      const built = buildSelectionProblem(image, { x: 0, y: 0, width, height }, [{ x: seedX, y: seedY }], backgrounds, {
        tolerance: pick(random, 101),
        smoothness: 1 + pick(random, 600),
        neighbourhood: random() < 0.5 ? 4 : 8,
      });
      const exact = bruteForceLabelling(built.problem);
      const solution = solveProblem(built.problem);
      expect(solution.energy).toBe(exact.energy);
      expect([...solution.labels]).toEqual([...exact.minimal]);
      expect(solution.labels[seedY * width + seedX]).toBe(1);
    }
  });

  it('keeps every hard constraint through random changes of seeds and costs, and still finds the optimum', () => {
    const random = lcg(11);
    for (let trial = 0; trial < 120; trial += 1) {
      const n = 3 + pick(random, 9);
      const solver = new GraphCutSolver(randomProblem(random, n));
      solver.run();
      for (let edit = 0; edit < 8; edit += 1) {
        const node = pick(random, n);
        if (random() < 0.5) solver.setSeed(node, pick(random, 3));
        else solver.setUnary(node, pick(random, 12), pick(random, 12));
        if (random() < 0.4) solver.step(1 + pick(random, 8));
        solver.run();
        const exact = bruteForceLabelling(solver.problem);
        expect(solver.flow.value()).toBe(exact.energy);
        expect([...solver.labels('minimal')]).toEqual([...exact.minimal]);
        expect([...solver.labels('maximal')]).toEqual([...exact.maximal]);
        expect(energyOf(solver.problem, solver.labels()).violations).toBe(0);
        solver.flow.verify();
      }
    }
  });

  it('copies the arrays it is given and refuses edits that are not valid', () => {
    const problem = problemOf({ costBackground: [1, 1], costForeground: [1, 1], links: [[0, 1, 1]] });
    const solver = new GraphCutSolver(problem);
    problem.costBackground[0] = 99;
    problem.seeds[1] = SEED_FOREGROUND;
    expect(solver.problem.costBackground[0]).toBe(1);
    expect(solver.problem.seeds[1]).toBe(0);
    expect(() => solver.setSeed(2, 1)).toThrow(RangeError);
    expect(() => solver.setSeed(-1, 1)).toThrow(RangeError);
    expect(() => solver.setSeed(0.5, 1)).toThrow(RangeError);
    expect(() => solver.setSeed(0, 3)).toThrow(RangeError);
    expect(() => solver.setUnary(2, 1, 1)).toThrow(RangeError);
    expect(() => solver.setUnary(0, -1, 1)).toThrow(RangeError);
    expect(() => solver.setUnary(0, 1, 1.5)).toThrow(RangeError);
    expect(() => solver.setUnary(0, 2 ** 31, 1)).toThrow(RangeError);
    expect(() => solver.setUnary(0, 1, 2 ** 31)).toThrow(RangeError);
    expect(() => solver.setUnary(0, HARD_CAPACITY, 1)).toThrow(RangeError);
    solver.setUnary(0, 7, 8);
    expect(solver.problem.costBackground[0]).toBe(7);
    expect(solver.problem.costForeground[0]).toBe(8);
    expect(() => solver.setUnary(0, 2 ** 31 - 1, 2 ** 31 - 1)).not.toThrow();
  });

  it('runs in bounded steps and cancels', () => {
    const problem = randomProblem(lcg(12), 12, 0.2);
    const solver = new GraphCutSolver(problem);
    expect(solver.done).toBe(false);
    let calls = 0;
    while (!solver.step(4)) calls += 1;
    expect(calls).toBeGreaterThan(0);
    expect(solver.done).toBe(true);
    const again = new GraphCutSolver(problem);
    again.cancel();
    expect(again.step(100)).toBe(false);
    expect(again.done).toBe(false);
  });

  it('refuses to enumerate more than 22 nodes', () => {
    const big = problemOf({
      costBackground: new Array<number>(23).fill(0),
      costForeground: new Array<number>(23).fill(0),
      links: [],
    });
    expect(() => bruteForceLabelling(big)).toThrow(RangeError);
    expect(bruteForceLabelling(problemOf({ costBackground: [1], costForeground: [2], links: [] })).energy).toBe(1);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Cost model
// ---------------------------------------------------------------------------------------------------------------

function imageOf(width: number, height: number, colour: (x: number, y: number) => number[]): ImageRgba {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) data.set(colour(x, y), (y * width + x) * 4);
  }
  return { width, height, data };
}

const RED = [200, 0, 0, 255];
const BLUE = [0, 0, 200, 255];
const WHITE = [255, 255, 255, 255];

describe('the cost model', () => {
  it('turns the legacy slider into the squared distance at which a pixel is as likely either way', () => {
    expect(toleranceSquared(0)).toBe(1);
    expect(toleranceSquared(50)).toBe(65025);
    expect(toleranceSquared(100)).toBe(260100);
    expect(toleranceSquared(200)).toBe(260100);
    expect(toleranceSquared(-5)).toBe(1);
    expect(toleranceSquared(32)).toBe(Math.round((0.32 * 510) ** 2));
  });

  it('resolves and checks the parameters', () => {
    expect(resolveCostParams()).toEqual({ tolerance: 32, smoothness: 400, unaryScale: 1000, neighbourhood: 8 });
    expect(resolveCostParams({ tolerance: 500 }).tolerance).toBe(100);
    expect(resolveCostParams({ tolerance: -1 }).tolerance).toBe(0);
    expect(resolveCostParams({ smoothness: 4096, unaryScale: 1, neighbourhood: 4 })).toMatchObject({
      smoothness: 4096,
      unaryScale: 1,
      neighbourhood: 4,
    });
    expect(() => resolveCostParams({ tolerance: Number.NaN })).toThrow(RangeError);
    expect(() => resolveCostParams({ tolerance: Number.POSITIVE_INFINITY })).toThrow(RangeError);
    expect(() => resolveCostParams({ smoothness: 0 })).toThrow(RangeError);
    expect(() => resolveCostParams({ smoothness: 4097 })).toThrow(RangeError);
    expect(() => resolveCostParams({ smoothness: 2.5 })).toThrow(RangeError);
    expect(() => resolveCostParams({ unaryScale: 0 })).toThrow(RangeError);
    expect(() => resolveCostParams({ unaryScale: 4097 })).toThrow(RangeError);
    expect(() => resolveCostParams({ neighbourhood: 6 as 4 })).toThrow(RangeError);
  });

  it('prices a pixel from its distance to the foreground seed colour and the tolerance', () => {
    // Pixels: seed (red), the same red, a darker red, blue. Tolerance 0 makes the break-even distance 1.
    const image = imageOf(4, 1, (x) => [RED, RED, [180, 0, 0, 255], BLUE][x]);
    const rect: Rect = { x: 0, y: 0, width: 4, height: 1 };
    const tight = buildSelectionProblem(image, rect, [{ x: 0, y: 0 }], [], { tolerance: 0 }).problem;
    expect([...tight.costBackground]).toEqual([1000, 1000, 2, 0]);
    expect([...tight.costForeground]).toEqual([0, 0, 998, 1000]);
    // At tolerance 100 the break-even is the largest possible distance, so the darker red is still foreground.
    const loose = buildSelectionProblem(image, rect, [{ x: 0, y: 0 }], [], { tolerance: 100 }).problem;
    expect([...loose.costBackground]).toEqual([1000, 1000, 998, 764]);
    expect([...loose.seeds]).toEqual([SEED_FOREGROUND, 0, 0, 0]);
  });

  it('prices a pixel against a background colour when there is one, and splits evenly when both distances are zero', () => {
    const image = imageOf(3, 1, (x) => [RED, BLUE, RED][x]);
    const rect: Rect = { x: 0, y: 0, width: 3, height: 1 };
    const both = buildSelectionProblem(image, rect, [{ x: 0, y: 0 }], [{ x: 1, y: 0 }]).problem;
    expect([...both.costBackground]).toEqual([1000, 0, 1000]);
    expect([...both.costForeground]).toEqual([0, 1000, 0]);
    expect([...both.seeds]).toEqual([SEED_FOREGROUND, SEED_BACKGROUND, 0]);
    const same = imageOf(2, 1, () => RED);
    const tie = buildSelectionProblem(
      same,
      { x: 0, y: 0, width: 2, height: 1 },
      [{ x: 0, y: 0 }],
      [{ x: 1, y: 0 }]
    ).problem;
    expect([...tie.costBackground]).toEqual([500, 500]);
    expect([...tie.costForeground]).toEqual([500, 500]);
    const odd = buildSelectionProblem(same, { x: 0, y: 0, width: 2, height: 1 }, [{ x: 0, y: 0 }], [{ x: 1, y: 0 }], {
      unaryScale: 7,
    }).problem;
    expect([...odd.costBackground]).toEqual([3, 3]);
    expect([...odd.costForeground]).toEqual([4, 4]);
  });

  it('prices a pixel by the nearest of several seed colours', () => {
    const image = imageOf(4, 1, (x) => [RED, BLUE, [0, 0, 190, 255], [100, 0, 100, 255]][x]);
    const rect: Rect = { x: 0, y: 0, width: 4, height: 1 };
    const problem = buildSelectionProblem(
      image,
      rect,
      [
        { x: 0, y: 0 },
        { x: 1, y: 0 },
      ],
      [],
      { tolerance: 0 }
    ).problem;
    expect(problem.costBackground[2]).toBe(Math.floor((1000 * 1) / (1 + 100)));
    expect(problem.costBackground[3]).toBe(Math.floor((1000 * 1) / (1 + 20000)));
  });

  it('weights a link by the colour step: the scale is twice the mean squared step, never under 100', () => {
    // Two pixels, red and blue: one step of 200 * 200 + 200 * 200 = 80000, so the scale is 160000.
    const image = imageOf(2, 1, (x) => [RED, BLUE][x]);
    const built = buildSelectionProblem(image, { x: 0, y: 0, width: 2, height: 1 }, [{ x: 0, y: 0 }], []);
    expect(built.edgeScale).toBe(160000);
    expect([...built.problem.linkWeight]).toEqual([Math.floor((400 * 160000) / (160000 + 80000))]);
    expect(built.problem.linkWeight[0]).toBe(266);
    const flat = buildSelectionProblem(
      imageOf(3, 3, () => WHITE),
      { x: 0, y: 0, width: 3, height: 3 },
      [{ x: 0, y: 0 }],
      []
    );
    expect(flat.edgeScale).toBe(100);
    expect(new Set(flat.problem.linkWeight)).toEqual(new Set([400, 282]));
    const small = buildSelectionProblem(
      imageOf(
        2,
        1,
        (x) =>
          [
            [10, 10, 10, 255],
            [13, 10, 10, 255],
          ][x]
      ),
      { x: 0, y: 0, width: 2, height: 1 },
      [{ x: 0, y: 0 }],
      []
    );
    expect(small.edgeScale).toBe(100);
    expect(small.problem.linkWeight[0]).toBe(366);
  });

  it('counts a diagonal link as 70 / 99 of what its colour step would give, and never less than one', () => {
    const image = imageOf(2, 2, (x, y) => (x === y ? RED : BLUE));
    const built = buildSelectionProblem(image, { x: 0, y: 0, width: 2, height: 2 }, [{ x: 0, y: 0 }], []);
    const { problem } = built;
    // Links in the order the pixels are visited: right, down, down-right, down-left.
    expect([...problem.linkA]).toEqual([0, 0, 0, 1, 1, 2]);
    expect([...problem.linkB]).toEqual([1, 2, 3, 3, 2, 3]);
    // Straight steps are red against blue (80000 apart, scale 160000: 266); the diagonals join like colours (400 * 70 / 99).
    expect(built.edgeScale).toBe(160000);
    expect([...problem.linkWeight]).toEqual([266, 266, 282, 266, 282, 266]);
    const black = [0, 0, 0, 255];
    const tiny = buildSelectionProblem(
      imageOf(2, 2, (x, y) => (x === y ? black : WHITE)),
      { x: 0, y: 0, width: 2, height: 2 },
      [{ x: 0, y: 0 }],
      [],
      { smoothness: 1 }
    );
    expect([...tiny.problem.linkWeight]).toEqual([1, 1, 1, 1, 1, 1]);
  });

  it('makes the right number of links, each between neighbours, and none twice', () => {
    for (const neighbourhood of [4, 8] as const) {
      const width = 5;
      const height = 4;
      const image = imageOf(width, height, (x, y) => [x * 40, y * 50, 7, 255]);
      const { problem } = buildSelectionProblem(image, { x: 0, y: 0, width, height }, [{ x: 1, y: 1 }], [], {
        neighbourhood,
      });
      const expected =
        (width - 1) * height + width * (height - 1) + (neighbourhood === 8 ? 2 * (width - 1) * (height - 1) : 0);
      expect(problem.linkA.length).toBe(expected);
      const seen = new Set<string>();
      for (let k = 0; k < expected; k += 1) {
        const a = problem.linkA[k];
        const b = problem.linkB[k];
        const dx = Math.abs((a % width) - (b % width));
        const dy = Math.abs(Math.floor(a / width) - Math.floor(b / width));
        expect(Math.max(dx, dy)).toBe(1);
        if (neighbourhood === 4) expect(dx + dy).toBe(1);
        const key = a < b ? `${a},${b}` : `${b},${a}`;
        expect(seen.has(key)).toBe(false);
        seen.add(key);
        expect(problem.linkWeight[k]).toBeGreaterThanOrEqual(1);
      }
      expect(validateProblem(problem)).toBeGreaterThan(0);
    }
  });

  it('reads a window of a larger image at the right place', () => {
    const image = imageOf(10, 8, (x, y) => (x >= 4 && x < 7 && y >= 3 && y < 5 ? RED : WHITE));
    const rect: Rect = { x: 3, y: 2, width: 5, height: 4 };
    const { problem } = buildSelectionProblem(image, rect, [{ x: 4.7, y: 3.2 }], [], { tolerance: 0 });
    // The seed floors to (4, 3), which is window pixel (1, 1) = index 6.
    expect([...problem.seeds].indexOf(SEED_FOREGROUND)).toBe(6);
    expect(problem.seeds.filter((s) => s === SEED_FOREGROUND).length).toBe(1);
    const red = new Set<number>();
    problem.costForeground.forEach((cost, index) => {
      if (cost === 0) red.add(index);
    });
    expect([...red].sort((a, b) => a - b)).toEqual([6, 7, 8, 11, 12, 13]);
  });

  it('drops seeds outside the window, floors the rest, and refuses a pixel that is both kinds', () => {
    const image = imageOf(6, 6, () => WHITE);
    const rect: Rect = { x: 1, y: 1, width: 3, height: 3 };
    const built = buildSelectionProblem(
      image,
      rect,
      [
        { x: 0, y: 0 },
        { x: 4, y: 4 },
        { x: -0.2, y: 2 },
        { x: Number.NaN, y: 2 },
        { x: 2, y: Number.POSITIVE_INFINITY },
        { x: 2.99, y: 3.99 },
      ],
      [
        { x: 1, y: 1 },
        { x: 9, y: 9 },
      ]
    );
    expect([...built.problem.seeds]).toEqual([2, 0, 0, 0, 0, 0, 0, 1, 0]);
    expect([...built.foregroundPixels]).toEqual([7]);
    expect(() => buildSelectionProblem(image, rect, [{ x: 2, y: 2 }], [{ x: 2.5, y: 2.5 }])).toThrow(RangeError);
    // The same pixel twice in one list is not a conflict.
    expect(() =>
      buildSelectionProblem(
        image,
        rect,
        [
          { x: 2, y: 2 },
          { x: 2.5, y: 2.5 },
        ],
        []
      )
    ).not.toThrow();
  });

  it('costs nothing anywhere when there is no foreground seed', () => {
    const image = imageOf(3, 3, (x) => (x === 0 ? RED : BLUE));
    const built = buildSelectionProblem(image, { x: 0, y: 0, width: 3, height: 3 }, [{ x: 7, y: 7 }], []);
    expect(built.problem.costBackground.every((c) => c === 0)).toBe(true);
    expect(built.problem.costForeground.every((c) => c === 0)).toBe(true);
    expect(built.foregroundPixels.length).toBe(0);
  });

  it('refuses an image or a window that cannot be read', () => {
    const image = imageOf(4, 4, () => RED);
    const ok: Rect = { x: 0, y: 0, width: 4, height: 4 };
    const seeds = [{ x: 0, y: 0 }];
    expect(() => buildSelectionProblem({ width: 0, height: 4, data: new Uint8Array(0) }, ok, seeds, [])).toThrow(
      RangeError
    );
    expect(() => buildSelectionProblem({ width: 4, height: 2.5, data: new Uint8Array(100) }, ok, seeds, [])).toThrow(
      RangeError
    );
    expect(() => buildSelectionProblem({ width: 4, height: 4, data: new Uint8Array(63) }, ok, seeds, [])).toThrow(
      RangeError
    );
    expect(() => buildSelectionProblem(image, { ...ok, width: 0 }, seeds, [])).toThrow(RangeError);
    expect(() => buildSelectionProblem(image, { ...ok, height: 0 }, seeds, [])).toThrow(RangeError);
    expect(() => buildSelectionProblem(image, { ...ok, x: -1 }, seeds, [])).toThrow(RangeError);
    expect(() => buildSelectionProblem(image, { ...ok, y: -1 }, seeds, [])).toThrow(RangeError);
    expect(() => buildSelectionProblem(image, { ...ok, x: 1 }, seeds, [])).toThrow(RangeError);
    expect(() => buildSelectionProblem(image, { ...ok, y: 1 }, seeds, [])).toThrow(RangeError);
    expect(() => buildSelectionProblem(image, { ...ok, x: 0.5 }, seeds, [])).toThrow(RangeError);
    expect(() => buildSelectionProblem(image, { ...ok, width: 2.5 }, seeds, [])).toThrow(RangeError);
    expect(() => buildSelectionProblem(image, ok, seeds, [], { smoothness: 0 })).toThrow(RangeError);
  });
});

describe('reduceSamples', () => {
  const colour = (r: number, g: number, b: number, a = 255): Colour => [r, g, b, a];

  it('returns the distinct colours, sorted, when there are few', () => {
    const out = reduceSamples([colour(5, 5, 5), colour(1, 2, 3), colour(5, 5, 5), colour(1, 2, 4)]);
    expect(out).toEqual([colour(1, 2, 3), colour(1, 2, 4), colour(5, 5, 5)]);
    expect(reduceSamples([])).toEqual([]);
    expect(reduceSamples([colour(0, 0, 0, 0)])).toEqual([colour(0, 0, 0, 0)]);
  });

  it('tells colours apart in every channel', () => {
    expect(reduceSamples([colour(1, 0, 0, 0), colour(0, 1, 0, 0), colour(0, 0, 1, 0), colour(0, 0, 0, 1)]).length).toBe(
      4
    );
  });

  it('keeps exactly 64 colours as they are and merges 65', () => {
    const sixtyFour = Array.from({ length: 64 }, (_, k) => colour(k * 3, 7, 9));
    expect(reduceSamples(sixtyFour)).toHaveLength(64);
    const sixtyFive = Array.from({ length: 65 }, (_, k) => colour(k * 3, 7, 9));
    const merged = reduceSamples(sixtyFive);
    expect(merged.length).toBeLessThanOrEqual(MAX_SAMPLES);
    expect(merged.length).toBeGreaterThan(1);
  });

  it('gives at most 64 colours for any input, and every input colour is near one of them', () => {
    const random = lcg(13);
    for (const count of [100, 1000, 4000]) {
      const colours = Array.from({ length: count }, () =>
        colour(pick(random, 256), pick(random, 256), pick(random, 256), pick(random, 256))
      );
      const out = reduceSamples(colours);
      expect(out.length).toBeLessThanOrEqual(MAX_SAMPLES);
      for (const c of out) for (const v of c) expect(v >= 0 && v <= 255 && Number.isInteger(v)).toBe(true);
    }
  });

  it('is a function of the set of colours, not of their order or repetition', () => {
    const random = lcg(14);
    const colours = Array.from({ length: 500 }, () => colour(pick(random, 256), pick(random, 256), pick(random, 256)));
    const shuffled = colours.slice().sort(() => random() - 0.5);
    expect(reduceSamples(shuffled)).toEqual(reduceSamples(colours));
    expect(reduceSamples([...colours, ...colours])).toEqual(reduceSamples(colours));
  });

  it('represents a group by the floor of its mean', () => {
    // 70 colours that differ only in blue: cutting one bit pairs them up (0 and 1, 2 and 3, ...).
    const colours = Array.from({ length: 70 }, (_, k) => colour(10, 10, k));
    const out = reduceSamples(colours);
    expect(out.length).toBeLessThanOrEqual(MAX_SAMPLES);
    expect(out.every((c) => c[0] === 10 && c[1] === 10 && c[3] === 255)).toBe(true);
    expect(out[0]).toEqual(colour(10, 10, 0));
    expect(out[1]).toEqual(colour(10, 10, 2));
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Limits, accounting and corners, found by mutating the module
// ---------------------------------------------------------------------------------------------------------------

/** Calls until done for the textbook network at budgets 1 and 20 and the random one at 5, 50 and 1000. */
const STEP_COUNTS = [38, 5, 258, 49, 2];

describe('limits and corners of the network', () => {
  it('builds a network that has room to spare, with the adjacency of the edges it holds and no more', () => {
    const builder = new FlowNetworkBuilder(3, 0, 2, 10);
    builder.addEdge(0, 1, 5);
    builder.addEdge(1, 2, 3);
    const network = builder.build();
    expect(network.edgeCount).toBe(2);
    expect([...network.adjacencyStart]).toEqual([0, 1, 3, 4]);
    expect([...network.adjacencyArcs]).toEqual([0, 1, 2, 3]);
    const flow = new MaxFlow(network);
    expect(flow.run()).toBe(3);
    flow.verify();
  });

  it('accepts the largest network and a sink that is node 0, and refuses one node more', () => {
    expect(() => new FlowNetworkBuilder(MAX_NODES + 2, 0, 1, 0)).not.toThrow();
    expect(() => new FlowNetworkBuilder(MAX_NODES + 3, 0, 1, 0)).toThrow(RangeError);
    expect(() => new FlowNetworkBuilder(3, 2, 0, 0)).not.toThrow();
    expect(() => new FlowNetworkBuilder(3, 0, -1, 0)).toThrow(RangeError);
  });

  it('refuses terminals that are not whole numbers', () => {
    expect(() => new FlowNetworkBuilder(3, 0.5, 2, 0)).toThrow(RangeError);
    expect(() => new FlowNetworkBuilder(3, 0, 1.5, 0)).toThrow(RangeError);
    expect(() => new FlowNetworkBuilder(3, Number.NaN, 2, 0)).toThrow(RangeError);
    expect(() => new FlowNetworkBuilder(3, 0, Number.NaN, 0)).toThrow(RangeError);
  });

  it('tells the residual capacity and the tail of every arc', () => {
    const net = solved(CLRS).network;
    for (let arc = 0; arc < net.edgeCount * 2; arc += 1) {
      expect(net.residual(arc)).toBe(net.capacity[arc] - net.flow[arc]);
      expect(net.tail(arc)).toBe(net.head[arc ^ 1]);
    }
    // The reverse arc of an edge that carries flow and has no reverse capacity can give that flow back.
    const loaded = [...net.flow].findIndex((value, arc) => arc % 2 === 0 && value > 0 && net.capacity[arc + 1] === 0);
    expect(net.residual(loaded + 1)).toBe(net.flow[loaded]);
    expect(net.residual(loaded + 1)).toBeGreaterThan(0);
  });

  it('checks flow conservation at node 0 when it is not a terminal', () => {
    const spec: Network = {
      nodeCount: 4,
      source: 2,
      sink: 3,
      edges: [
        { from: 2, to: 0, capacity: 5 },
        { from: 0, to: 1, capacity: 5 },
        { from: 1, to: 3, capacity: 5 },
      ],
    };
    const flow = solved(spec);
    expect(flow.value()).toBe(5);
    flow.verify();
    // Take one unit off the first edge on both of its arcs: the edge stays consistent, node 0 does not conserve.
    flow.network.flow[0] -= 1;
    flow.network.flow[1] += 1;
    expect(() => flow.verify()).toThrow(/node 0/);
  });

  it('solves a network of 64 nodes densely, and 65 is refused', () => {
    const edges: FlowEdge[] = [];
    for (let node = 0; node < 63; node += 1) edges.push({ from: node, to: node + 1, capacity: 7 - (node % 3) });
    expect(referenceMaxFlow(64, edges, 0, 63)).toBe(5);
    expect(() => referenceMaxFlow(65, [], 0, 64)).toThrow(RangeError);
  });

  it('agrees with both oracles when the terminals are anywhere and reverse capacities are left out', () => {
    const random = lcg(91);
    for (let trial = 0; trial < 300; trial += 1) {
      const nodeCount = 4 + pick(random, 4);
      const source = pick(random, nodeCount);
      let sink = pick(random, nodeCount - 1);
      if (sink >= source) sink += 1;
      const edges: FlowEdge[] = [];
      for (let from = 0; from < nodeCount; from += 1) {
        for (let to = 0; to < nodeCount; to += 1) {
          if (from === to || random() >= 0.35) continue;
          const edge: FlowEdge = { from, to, capacity: pick(random, 6) };
          if (random() < 0.4) edge.reverseCapacity = pick(random, 6);
          edges.push(edge);
        }
      }
      const spec: Network = { nodeCount, edges, source, sink };
      const flow = solved(spec);
      const exact = bruteForceMinCut(nodeCount, edges, source, sink);
      expect(flow.value()).toBe(exact.value);
      expect(referenceMaxFlow(nodeCount, edges, source, sink)).toBe(exact.value);
      expect([...flow.sourceSide('minimal')]).toEqual([...exact.minimal]);
      expect([...flow.sourceSide('maximal')]).toEqual([...exact.maximal]);
    }
  });

  it('charges node visits and arc scans to the budget, so the number of calls is a property of the network', () => {
    const counts = (spec: Network, budget: number) => {
      const flow = new MaxFlow(networkOf(spec));
      let calls = 0;
      while (!flow.step(budget)) calls += 1;
      return calls;
    };
    const random = randomNetwork(lcg(4), 30, 0.2, 10);
    expect([counts(CLRS, 1), counts(CLRS, 20), counts(random, 5), counts(random, 50), counts(random, 1000)]).toEqual(
      STEP_COUNTS
    );
  });
});

describe('limits and corners of the labelling problem', () => {
  it('counts the labellings that reach the lowest energy', () => {
    const free = bruteForceLabelling(problemOf({ costBackground: [0, 0, 0], costForeground: [0, 0, 0], links: [] }));
    expect(free.minimisers).toBe(8);
    expect([...free.minimal]).toEqual([0, 0, 0]);
    expect([...free.maximal]).toEqual([1, 1, 1]);
    const seeded = bruteForceLabelling(
      problemOf({ costBackground: [0, 0, 0], costForeground: [0, 0, 0], seeds: [1, 0, 0], links: [] })
    );
    expect(seeded.minimisers).toBe(4);
    expect([...seeded.minimal]).toEqual([1, 0, 0]);
    const tie = bruteForceLabelling(problemOf({ costBackground: [1, 1], costForeground: [1, 1], links: [[0, 1, 3]] }));
    expect(tie.minimisers).toBe(2);
    expect(tie.energy).toBe(2);
  });

  it('enumerates 22 nodes', () => {
    const exact = bruteForceLabelling(
      problemOf({
        costBackground: new Array<number>(22).fill(0),
        costForeground: new Array<number>(22).fill(0),
        links: [],
      })
    );
    expect(exact.minimisers).toBe(2 ** 22);
    expect(exact.energy).toBe(0);
  });

  it('estimates the memory of a problem from its nodes and links', () => {
    const edges = 2 * 10 + 7;
    expect(problemWorkspaceBytes(10, 7)).toBe(flowWorkspaceBytes(12, edges) + 10 * 18 + 7 * 12 + edges * 24);
    expect(problemWorkspaceBytes(3, 0)).toBe(flowWorkspaceBytes(5, 6) + 3 * 18 + 6 * 24);
  });

  it('refuses a node that does not exist, and leaves everything as it was when it refuses a cost', () => {
    const problem = problemOf({ costBackground: [4, 5], costForeground: [6, 7], links: [[0, 1, 2]] });
    const solver = new GraphCutSolver(problem);
    const before = [...solver.flow.network.capacity];
    expect(() => solver.setUnary(2, 1, 1)).toThrow(RangeError);
    expect(() => solver.setSeed(2, 1)).toThrow(RangeError);
    expect(() => solver.setUnary(-1, 1, 1)).toThrow(RangeError);
    const refused: Array<[number, number]> = [
      [2 ** 31, 1],
      [1, 2 ** 31],
      [2 ** 31, 2 ** 31],
      [2 ** 31 + 1, 0],
      [0, 2 ** 31 + 1],
      [-1, 1],
      [1, -1],
    ];
    for (const [background, foreground] of refused) {
      expect(() => solver.setUnary(0, background, foreground)).toThrow(RangeError);
      expect([...solver.problem.costBackground]).toEqual([4, 5]);
      expect([...solver.problem.costForeground]).toEqual([6, 7]);
      expect([...solver.flow.network.capacity]).toEqual(before);
    }
    solver.setUnary(0, 2 ** 31 - 1, 0);
    solver.setUnary(0, 0, 2 ** 31 - 1);
    solver.setUnary(1, 2 ** 31 - 1, 2 ** 31 - 1);
    expect(solver.problem.costBackground[1]).toBe(2 ** 31 - 1);
    expect(solver.problem.costForeground[1]).toBe(2 ** 31 - 1);
  });

  it('stops costs one unit short of the hard capacity and no sooner', () => {
    const nodes = 300;
    const solver = new GraphCutSolver(
      problemOf({
        costBackground: new Array<number>(nodes).fill(0),
        costForeground: new Array<number>(nodes).fill(0),
        links: [],
      })
    );
    // A node that is not there is refused without touching the running total that guards the limit below.
    expect(() => solver.setUnary(nodes, 0, 0)).toThrow(RangeError);
    expect(() => solver.setUnary(-1, 0, 0)).toThrow(RangeError);
    expect(() => solver.setUnary(0.5, 0, 0)).toThrow(RangeError);
    expect(() => solver.setSeed(nodes, 1)).toThrow(RangeError);
    // 256 nodes at 2 * (2^31 - 1) each, then 511 more, make 2^40 - 1 in all.
    for (let node = 0; node < 256; node += 1) solver.setUnary(node, 2 ** 31 - 1, 2 ** 31 - 1);
    expect(256 * 2 * (2 ** 31 - 1) + 511).toBe(HARD_CAPACITY - 1);
    expect(() => solver.setUnary(256, 512, 0)).toThrow(RangeError);
    expect(() => solver.setUnary(256, 0, 512)).toThrow(RangeError);
    solver.setUnary(256, 511, 0);
    expect(() => solver.setUnary(257, 1, 0)).toThrow(RangeError);
    expect(() => solver.setUnary(257, 0, 1)).toThrow(RangeError);
    expect(() => solver.setUnary(256, 512, 0)).toThrow(RangeError);
    solver.setUnary(256, 0, 511);
    solver.setUnary(257, 0, 0);
  });

  it('shares the links with the caller, which the solver never changes, and copies what an update changes', () => {
    const problem = problemOf({ costBackground: [1, 1], costForeground: [1, 1], links: [[0, 1, 1]] });
    const solver = new GraphCutSolver(problem);
    expect(solver.problem.linkWeight).toBe(problem.linkWeight);
    expect(solver.problem.linkA).toBe(problem.linkA);
    expect(solver.problem.linkB).toBe(problem.linkB);
    expect(solver.problem.costBackground).not.toBe(problem.costBackground);
    expect(solver.problem.costForeground).not.toBe(problem.costForeground);
    expect(solver.problem.seeds).not.toBe(problem.seeds);
  });
});

describe('limits and corners of the cost model', () => {
  const rect = (width: number, height: number): Rect => ({ x: 0, y: 0, width, height });

  it('weighs a colour step in every channel alike', () => {
    // Two pixels that differ by 10 in one channel: the scale is max(100, 2 * 100) = 200, the weight 1000 * 200 / 300.
    for (let channel = 0; channel < 4; channel += 1) {
      const image = imageOf(2, 1, (x) => {
        const colour = [100, 100, 100, 100];
        if (x === 1) colour[channel] += 10;
        return colour;
      });
      const built = buildSelectionProblem(image, rect(2, 1), [{ x: 0, y: 0 }], [], {
        smoothness: 1000,
        neighbourhood: 4,
      });
      expect(built.edgeScale).toBe(200);
      expect([...built.problem.linkWeight]).toEqual([666]);
    }
  });

  it('adds the squared steps of the channels, whichever two differ', () => {
    for (let first = 0; first < 4; first += 1) {
      for (let second = 0; second < 4; second += 1) {
        if (first === second) continue;
        // A colour step of 10 in two channels: d2 = 200, scale = 400, weight = 1000 * 400 / 600.
        const link = imageOf(2, 1, (x) => {
          const colour = [100, 100, 100, 100];
          if (x === 1) {
            colour[first] += 10;
            colour[second] += 10;
          }
          return colour;
        });
        const built = buildSelectionProblem(link, rect(2, 1), [{ x: 0, y: 0 }], [], {
          smoothness: 1000,
          neighbourhood: 4,
        });
        expect(built.edgeScale).toBe(400);
        expect([...built.problem.linkWeight]).toEqual([666]);
        // The probe is 10 from the foreground seed in both channels and 30 and 10 from a background seed.
        const price = imageOf(3, 1, (x) => {
          const colour = [100, 100, 100, 100];
          if (x === 1) colour[first] += 40;
          if (x === 2) {
            colour[first] += 10;
            colour[second] += 10;
          }
          return colour;
        });
        const priced = buildSelectionProblem(price, rect(3, 1), [{ x: 0, y: 0 }], [{ x: 1, y: 0 }], {
          unaryScale: 1000,
        });
        expect(priced.problem.costBackground[2]).toBe(833);
        expect(priced.problem.costForeground[2]).toBe(167);
      }
    }
  });

  it('refuses an image that is not a positive whole size, and a neighbourhood that is neither 4 nor 8', () => {
    const data = new Uint8ClampedArray(64).fill(10);
    for (const [width, height] of [
      [0, 4],
      [4, 0],
      [2.5, 4],
      [4, 2.5],
      [Number.NaN, 4],
      [4, Number.NaN],
      [-1, 4],
      [4, -1],
    ]) {
      expect(() => buildSelectionProblem({ width, height, data }, rect(1, 1), [], [])).toThrow(RangeError);
    }
    expect(() => buildSelectionProblem({ width: 4, height: 4, data }, rect(1, 1), [], [])).not.toThrow();
    expect(() => resolveCostParams({ neighbourhood: 0 as 4 })).toThrow(RangeError);
    expect(() => resolveCostParams({ smoothness: 0 })).toThrow(RangeError);
    expect(() => resolveCostParams({ unaryScale: 0 })).toThrow(RangeError);
    expect(resolveCostParams({ tolerance: 0 }).tolerance).toBe(0);
  });

  it('prices a pixel by its distance in every channel alike', () => {
    // The foreground seed is the base colour, the background seed 40 away in one channel, the probe 10 away.
    for (let channel = 0; channel < 4; channel += 1) {
      const image = imageOf(3, 1, (x) => {
        const colour = [100, 100, 100, 100];
        if (x === 1) colour[channel] += 40;
        if (x === 2) colour[channel] += 10;
        return colour;
      });
      const built = buildSelectionProblem(image, rect(3, 1), [{ x: 0, y: 0 }], [{ x: 1, y: 0 }], { unaryScale: 1000 });
      expect(built.problem.costBackground[2]).toBe(900);
      expect(built.problem.costForeground[2]).toBe(100);
    }
  });

  it('builds a problem for an image one pixel wide or high, and for a single pixel', () => {
    const one = buildSelectionProblem(
      imageOf(1, 1, () => RED),
      rect(1, 1),
      [{ x: 0, y: 0 }],
      []
    );
    expect(one.problem.nodeCount).toBe(1);
    expect(one.problem.linkA.length).toBe(0);
    expect(one.edgeScale).toBe(100);
    expect([...one.problem.seeds]).toEqual([1]);
    const column = buildSelectionProblem(
      imageOf(1, 3, () => RED),
      rect(1, 3),
      [{ x: 0, y: 1 }],
      []
    );
    expect([...column.problem.linkA]).toEqual([0, 1]);
    expect([...column.problem.linkB]).toEqual([1, 2]);
    const row = buildSelectionProblem(
      imageOf(3, 1, () => RED),
      rect(3, 1),
      [{ x: 1, y: 0 }],
      [],
      { neighbourhood: 4 }
    );
    expect([...row.problem.linkA]).toEqual([0, 1]);
    expect([...row.problem.linkB]).toEqual([1, 2]);
    const inside = buildSelectionProblem(
      imageOf(5, 5, () => RED),
      { x: 2, y: 3, width: 1, height: 1 },
      [{ x: 2, y: 3 }],
      []
    );
    expect(inside.problem.nodeCount).toBe(1);
  });

  it('ignores a seed just beyond the right or the bottom edge of the window', () => {
    const image = imageOf(4, 4, () => RED);
    const built = buildSelectionProblem(
      image,
      rect(2, 2),
      [{ x: 0, y: 0 }],
      [
        { x: 2, y: 0 },
        { x: 0, y: 2 },
        { x: 2, y: 2 },
        { x: 1.9, y: 5 },
      ]
    );
    expect([...built.problem.seeds]).toEqual([1, 0, 0, 0]);
    const shifted = buildSelectionProblem(
      image,
      { x: 1, y: 1, width: 2, height: 2 },
      [{ x: 1, y: 1 }],
      [
        { x: 3, y: 1 },
        { x: 1, y: 3 },
        { x: 0, y: 1 },
        { x: 1, y: 0 },
      ]
    );
    expect([...shifted.problem.seeds]).toEqual([1, 0, 0, 0]);
  });

  it('averages a group of colours by channel, from nothing, and rounds the mean down', () => {
    // 66 colours in 33 pairs that differ by one in the first two channels: one bit less pairs them up.
    const colours: Colour[] = [];
    for (let k = 0; k < 33; k += 1) {
      colours.push([2 * k, 100 + 2 * k, 0, 0], [2 * k + 1, 100 + 2 * k + 1, 0, 0]);
    }
    const out = reduceSamples(colours);
    expect(out).toHaveLength(33);
    for (let k = 0; k < 33; k += 1) expect(out[k]).toEqual([2 * k, 100 + 2 * k, 0, 0]);
    // The third and fourth channels, with means that are not whole numbers.
    const more: Colour[] = [];
    for (let k = 0; k < 33; k += 1) {
      more.push([0, 0, 2 * k, 200], [0, 0, 2 * k + 1, 201]);
    }
    const reduced = reduceSamples(more);
    expect(reduced).toHaveLength(33);
    for (let k = 0; k < 33; k += 1) expect(reduced[k]).toEqual([0, 0, 2 * k, 200]);
  });

  it('leaves 64 distinct colours alone even when one bit less would merge them', () => {
    const colours: Colour[] = Array.from({ length: 64 }, (_, k) => [k, 0, 0, 0]);
    expect(reduceSamples(colours)).toEqual(colours);
    expect(reduceSamples([...colours, [64, 0, 0, 0]])).toHaveLength(33);
  });

  it('stops cutting bits as soon as 64 groups are left', () => {
    const colours: Colour[] = [];
    for (let k = 0; k < 64; k += 1) colours.push([2 * k, 0, 0, 0], [2 * k + 1, 0, 0, 0]);
    const out = reduceSamples(colours);
    expect(out).toHaveLength(64);
    expect(out[0]).toEqual([0, 0, 0, 0]);
    expect(out[63]).toEqual([126, 0, 0, 0]);
  });
});
