import { describe, expect, it } from 'vitest';
import { validateMesh, validateSilhouette, type Point2, type PuppetWarpIssue } from '../puppet-warp-arap.ts';

/**
 * Independent checks of the rest-mesh and silhouette topology validators. Every expectation comes from exact
 * integer arithmetic (BigInt orientation, rational triangle clipping, exact segment intersection, exact
 * point-in-polygon) written here, never from the validators' own predicates. Set PH_REVIEW_HEAVY=1 for the
 * large seed counts; the default counts keep the file well under a second.
 */

const SEEDS = process.env.PH_REVIEW_HEAVY === '1' ? 6000 : 300;

// ---------------------------------------------------------------------------------------------
// exact arithmetic

const big = (n: number): bigint => BigInt(n);
const orientExact = (a: Point2, b: Point2, c: Point2): bigint =>
  (big(b.x) - big(a.x)) * (big(c.y) - big(a.y)) - (big(b.y) - big(a.y)) * (big(c.x) - big(a.x));
const gcd = (a: bigint, b: bigint): bigint => {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) [x, y] = [y, x % y];
  return x;
};
class Q {
  readonly n: bigint;
  readonly d: bigint;
  constructor(n: bigint, d: bigint = 1n) {
    const sign = d < 0n ? -1n : 1n;
    const g = gcd(n, d) || 1n;
    this.n = (sign * n) / g;
    this.d = (sign * d) / g;
  }
  add(o: Q): Q {
    return new Q(this.n * o.d + o.n * this.d, this.d * o.d);
  }
  sub(o: Q): Q {
    return new Q(this.n * o.d - o.n * this.d, this.d * o.d);
  }
  mul(o: Q): Q {
    return new Q(this.n * o.n, this.d * o.d);
  }
  div(o: Q): Q {
    return new Q(this.n * o.d, this.d * o.n);
  }
  sign(): number {
    return this.n > 0n ? 1 : this.n < 0n ? -1 : 0;
  }
}
type QPoint = { x: Q; y: Q };

/** True when two counter-clockwise triangles share a region of positive area (clip one by the other, exactly). */
function overlapsExact(t1: readonly Point2[], t2: readonly Point2[]): boolean {
  let polygon: QPoint[] = t1.map((p) => ({ x: new Q(big(p.x)), y: new Q(big(p.y)) }));
  for (let i = 0; i < 3 && polygon.length > 0; i += 1) {
    const p = t2[i];
    const r = t2[(i + 1) % 3];
    const ex = new Q(big(r.x) - big(p.x));
    const ey = new Q(big(r.y) - big(p.y));
    const side = (pt: QPoint): Q => ex.mul(pt.y.sub(new Q(big(p.y)))).sub(ey.mul(pt.x.sub(new Q(big(p.x)))));
    const clipped: QPoint[] = [];
    for (let k = 0; k < polygon.length; k += 1) {
      const s = polygon[k];
      const e = polygon[(k + 1) % polygon.length];
      const fs = side(s);
      const fe = side(e);
      const sIn = fs.sign() >= 0;
      const eIn = fe.sign() >= 0;
      if (sIn) clipped.push(s);
      if (sIn !== eIn) {
        const t = fs.div(fs.sub(fe));
        clipped.push({ x: s.x.add(t.mul(e.x.sub(s.x))), y: s.y.add(t.mul(e.y.sub(s.y))) });
      }
    }
    polygon = clipped;
  }
  if (polygon.length < 3) return false;
  let area = new Q(0n);
  for (let k = 0; k < polygon.length; k += 1) {
    const a = polygon[k];
    const b = polygon[(k + 1) % polygon.length];
    area = area.add(a.x.mul(b.y).sub(b.x.mul(a.y)));
  }
  return area.sign() > 0;
}

/** First vertex whose incident triangles split into several edge-connected fans, or -1. */
function bowTieVertex(triangles: readonly (readonly number[])[], vertexCount: number): number {
  for (let v = 0; v < vertexCount; v += 1) {
    const links = triangles.filter((t) => t.includes(v)).map((t) => t.filter((x) => x !== v));
    const parent = new Map<number, number>();
    const find = (x: number): number => {
      let root = x;
      while (parent.get(root) !== root) root = parent.get(root)!;
      return root;
    };
    for (const [a, b] of links) for (const x of [a, b]) if (!parent.has(x)) parent.set(x, x);
    for (const [a, b] of links) parent.set(find(a), find(b));
    if (new Set([...parent.keys()].map(find)).size > 1) return v;
  }
  return -1;
}

const between = (a: Point2, b: Point2, p: Point2): boolean =>
  Math.min(a.x, b.x) <= p.x && p.x <= Math.max(a.x, b.x) && Math.min(a.y, b.y) <= p.y && p.y <= Math.max(a.y, b.y);

/** Closed segments ab and cd share a point, by the parametric form with exact integers. */
function segmentsMeetExact(a: Point2, b: Point2, c: Point2, d: Point2): boolean {
  const rx = big(b.x) - big(a.x);
  const ry = big(b.y) - big(a.y);
  const sx = big(d.x) - big(c.x);
  const sy = big(d.y) - big(c.y);
  const qx = big(c.x) - big(a.x);
  const qy = big(c.y) - big(a.y);
  const rxs = rx * sy - ry * sx;
  const qxr = qx * ry - qy * rx;
  if (rxs === 0n) {
    if (qxr !== 0n) return false;
    const rr = rx * rx + ry * ry;
    const t0 = qx * rx + qy * ry;
    const t1 = t0 + sx * rx + sy * ry;
    const lo = t0 < t1 ? t0 : t1;
    const hi = t0 < t1 ? t1 : t0;
    return rr === 0n ? between(c, d, a) && orientExact(c, d, a) === 0n : hi >= 0n && lo <= rr;
  }
  const t = qx * sy - qy * sx;
  const inUnit = (num: bigint): boolean => (rxs > 0n ? num >= 0n && num <= rxs : num <= 0n && num >= rxs);
  return inUnit(t) && inUnit(qxr);
}

const areaTwiceExact = (ring: readonly Point2[]): bigint =>
  ring.reduce((sum, a, i) => {
    const b = ring[(i + 1) % ring.length];
    return sum + big(a.x) * big(b.y) - big(b.x) * big(a.y);
  }, 0n);

function insideExact(p: Point2, ring: readonly Point2[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
    const a = ring[i];
    const b = ring[j];
    if (a.y > p.y !== b.y > p.y) {
      const num = (big(p.y) - big(a.y)) * (big(b.x) - big(a.x));
      const den = big(b.y) - big(a.y);
      const lhs = (big(p.x) - big(a.x)) * den;
      if (den > 0n ? lhs < num : lhs > num) inside = !inside;
    }
  }
  return inside;
}

type Region = { outer: Point2[]; holes: Point2[][] };

/** Exact verdict for rings that are already well formed in shape: true when the validators must accept. */
function silhouetteValidExact(regions: Region[]): boolean {
  const rings: { points: Point2[]; hole: boolean }[] = [];
  for (const region of regions) {
    rings.push({ points: region.outer, hole: false });
    for (const hole of region.holes) rings.push({ points: hole, hole: true });
  }
  for (const { points, hole } of rings) {
    if (points.length < 3) return false;
    if (points.some((p, i) => p.x === points[(i + 1) % points.length].x && p.y === points[(i + 1) % points.length].y)) {
      return false;
    }
    const area = areaTwiceExact(points);
    if (area === 0n || (hole ? area > 0n : area < 0n)) return false;
  }
  for (let i = 0; i < rings.length; i += 1) {
    const p = rings[i].points;
    const n = p.length;
    for (let s = 0; s < n; s += 1) {
      for (let u = s + 1; u < n; u += 1) {
        const adjacent = u === s + 1 || (s === 0 && u === n - 1);
        if (adjacent) {
          const shared = u === s + 1 ? p[(s + 1) % n] : p[s];
          const farA = u === s + 1 ? p[s] : p[(s + 1) % n];
          const farB = u === s + 1 ? p[(u + 1) % n] : p[u];
          const dot =
            (big(farA.x) - big(shared.x)) * (big(farB.x) - big(shared.x)) +
            (big(farA.y) - big(shared.y)) * (big(farB.y) - big(shared.y));
          if (orientExact(farA, shared, farB) === 0n && dot > 0n) return false;
        } else if (segmentsMeetExact(p[s], p[(s + 1) % n], p[u], p[(u + 1) % n])) {
          return false;
        }
      }
    }
    for (let j = i + 1; j < rings.length; j += 1) {
      const o = rings[j].points;
      for (let s = 0; s < n; s += 1) {
        for (let u = 0; u < o.length; u += 1) {
          if (segmentsMeetExact(p[s], p[(s + 1) % n], o[u], o[(u + 1) % o.length])) return false;
        }
      }
    }
  }
  for (let r = 0; r < regions.length; r += 1) {
    const { outer, holes } = regions[r];
    for (let h = 0; h < holes.length; h += 1) {
      if (!insideExact(holes[h][0], outer)) return false;
      if (holes.some((other, index) => index !== h && insideExact(holes[h][0], other))) return false;
    }
    for (let o = 0; o < regions.length; o += 1) {
      if (
        o !== r &&
        insideExact(outer[0], regions[o].outer) &&
        !regions[o].holes.some((hole) => insideExact(outer[0], hole))
      ) {
        return false;
      }
    }
  }
  return true;
}

// ---------------------------------------------------------------------------------------------
// seeded generators

function generator(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const between2 = (random: () => number, lo: number, hi: number): number => lo + Math.floor(random() * (hi - lo + 1));

function latticeMesh(random: () => number, size: number, count: number): { vertices: Point2[]; triangles: number[][] } {
  const ids = new Map<string, number>();
  const vertices: Point2[] = [];
  const triangles: number[][] = [];
  const seen = new Set<string>();
  const idOf = (p: Point2): number => {
    const key = `${p.x},${p.y}`;
    if (!ids.has(key)) {
      ids.set(key, vertices.length);
      vertices.push(p);
    }
    return ids.get(key)!;
  };
  for (let t = 0; t < count; t += 1) {
    let points = [0, 1, 2].map(() => ({ x: between2(random, 0, size), y: between2(random, 0, size) }));
    const o = orientExact(points[0], points[1], points[2]);
    if (o === 0n) continue;
    if (o < 0n) points = [points[0], points[2], points[1]];
    const indices = points.map(idOf);
    const key = [...indices].sort((a, b) => a - b).join();
    if (seen.has(key)) continue;
    seen.add(key);
    triangles.push(indices);
  }
  return { vertices, triangles };
}

const STRUCTURAL = new Set([
  'mesh-too-large',
  'empty-mesh',
  'triangle-index-out-of-range',
  'repeated-vertex-in-triangle',
  'duplicate-triangle',
  'non-manifold-edge',
  'degenerate-triangle',
  'inverted-triangle',
  'unreferenced-vertex',
]);

describe('rest mesh topology against an exact oracle', () => {
  it(`agrees with exact overlap and bow-tie classification on ${SEEDS * 2} seeded lattice meshes`, () => {
    let checked = 0;
    const kinds = { bowTie: 0, overlap: 0, valid: 0 };
    for (let seed = 1; seed <= SEEDS * 2; seed += 1) {
      const random = generator(seed);
      const mesh = latticeMesh(random, between2(random, 2, 6), between2(random, 2, 8));
      if (mesh.triangles.length === 0) continue;
      const issues = validateMesh({ vertices: mesh.vertices, triangles: mesh.triangles as [number, number, number][] });
      if (issues.some((issue) => STRUCTURAL.has(issue.code))) continue;
      checked += 1;
      const bowTie = bowTieVertex(mesh.triangles, mesh.vertices.length);
      const points = mesh.triangles.map((t) => t.map((i) => mesh.vertices[i]));
      const overlapping: string[] = [];
      for (let i = 0; i < points.length; i += 1) {
        for (let j = i + 1; j < points.length; j += 1)
          if (overlapsExact(points[i], points[j])) overlapping.push(`${i},${j}`);
      }
      if (bowTie >= 0) {
        kinds.bowTie += 1;
        expect(issues, `seed ${seed}`).toMatchObject([{ code: 'non-manifold-vertex', index: bowTie }]);
      } else if (overlapping.length > 0) {
        kinds.overlap += 1;
        expect(
          issues.map((i) => i.code),
          `seed ${seed}`
        ).toEqual(['overlapping-triangles']);
        const [, a, b] = issues[0].message.match(/triangles (\d+) and (\d+) overlap/)!;
        expect(overlapping, `seed ${seed}`).toContain(`${a},${b}`);
        expect(issues[0].index).toBe(Number(b));
      } else {
        kinds.valid += 1;
        expect(issues, `seed ${seed}`).toEqual([]);
      }
    }
    expect(checked).toBeGreaterThan(SEEDS / 3);
    expect(kinds.bowTie).toBeGreaterThan(0);
    expect(kinds.overlap).toBeGreaterThan(0);
    expect(kinds.valid).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------------------------
// the 4,000,000 candidate pair limit, to the exact pair

/** Groups of long diagonal strips: n triangles in a group make exactly n(n-1)/2 candidate pairs, groups none. */
function stripGroups(sizes: number[]): { vertices: Point2[]; triangles: [number, number, number][] } {
  const vertices: Point2[] = [];
  const triangles: [number, number, number][] = [];
  sizes.forEach((size, group) => {
    const dx = group * 20_000;
    const dy = group * 40_000;
    for (let i = 0; i < size; i += 1) {
      const base = vertices.length;
      const y = i * 3 + dy;
      vertices.push({ x: dx, y }, { x: dx + 10_000, y: y + 10_000 }, { x: dx + 10_000, y: y + 10_001 });
      triangles.push([base, base + 1, base + 2]);
    }
  });
  return { vertices, triangles };
}

describe('the candidate pair budget', () => {
  // C(2828,2) + C(72,2) + C(12,2) = 3,997,378 + 2,556 + 66 = 4,000,000; one more group of two adds the 4,000,001st pair
  it('accepts a mesh of exactly 4,000,000 candidate pairs and refuses 4,000,001', () => {
    expect(validateMesh(stripGroups([2828, 72, 12]))).toEqual([]);
    expect(validateMesh(stripGroups([2828, 72, 12, 2])).map((i) => i.code)).toEqual(['topology-budget']);
  });
});

describe('the sweep chooses the sparser axis', () => {
  const grid = (columns: number, rows: number): { vertices: Point2[]; triangles: [number, number, number][] } => {
    const vertices: Point2[] = [];
    const triangles: [number, number, number][] = [];
    for (let y = 0; y <= rows; y += 1) for (let x = 0; x <= columns; x += 1) vertices.push({ x, y });
    const id = (x: number, y: number): number => y * (columns + 1) + x;
    for (let y = 0; y < rows; y += 1) {
      for (let x = 0; x < columns; x += 1) {
        const [a, b, c, d] = [id(x, y), id(x + 1, y), id(x, y + 1), id(x + 1, y + 1)];
        if ((x + y) % 2 === 0) triangles.push([a, b, d], [a, d, c]);
        else triangles.push([a, b, c], [b, d, c]);
      }
    }
    return { vertices, triangles };
  };

  it('accepts a tall and a wide valid grid of 18,000 triangles', () => {
    expect(validateMesh(grid(18, 500))).toEqual([]);
    expect(validateMesh(grid(500, 18))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------
// silhouette limits and contacts

const square = (x: number, y: number, size: number, clockwise = false): Point2[] => {
  const ring = [
    { x, y },
    { x: x + size, y },
    { x: x + size, y: y + size },
    { x, y: y + size },
  ];
  return clockwise ? ring.reverse() : ring;
};
const circle = (cx: number, cy: number, radius: number, count: number, clockwise = false): Point2[] => {
  const ring = Array.from({ length: count }, (_, i) => ({
    x: cx + Math.round(radius * Math.cos((2 * Math.PI * i) / count)),
    y: cy + Math.round(radius * Math.sin((2 * Math.PI * i) / count)),
  }));
  return clockwise ? ring.reverse() : ring;
};
const codes = (issues: readonly PuppetWarpIssue[]): string[] => issues.map((i) => i.code);

describe('silhouette size limits to the exact ring and vertex', () => {
  it('accepts 256 rings and refuses 257, counting holes', () => {
    const regions = (count: number) =>
      Array.from({ length: count }, (_, i) => ({ outer: square(i * 10, 0, 5), holes: [] }));
    expect(validateSilhouette({ regions: regions(256) })).toEqual([]);
    expect(codes(validateSilhouette({ regions: regions(257) }))).toEqual(['silhouette-too-large']);
    const holes = (count: number) => Array.from({ length: count }, (_, i) => square(10 + i * 10, 10, 5, true));
    expect(validateSilhouette({ regions: [{ outer: square(0, 0, 4000), holes: holes(255) }] })).toEqual([]);
    expect(codes(validateSilhouette({ regions: [{ outer: square(0, 0, 4000), holes: holes(256) }] }))).toEqual([
      'silhouette-too-large',
    ]);
  });

  it('accepts 8,192 vertices and refuses 8,193, counting hole vertices', () => {
    expect(validateSilhouette({ regions: [{ outer: circle(0, 0, 1_000_000, 8192), holes: [] }] })).toEqual([]);
    expect(codes(validateSilhouette({ regions: [{ outer: circle(0, 0, 1_000_000, 8193), holes: [] }] }))).toEqual([
      'silhouette-too-large',
    ]);
    const outer = square(-1_000_000, -1_000_000, 4_000_000);
    const hole = (count: number, cx: number) => circle(cx, 0, 100_000, count, true);
    expect(validateSilhouette({ regions: [{ outer, holes: [hole(4094, 0), hole(4094, 500_000)] }] })).toEqual([]);
    expect(codes(validateSilhouette({ regions: [{ outer, holes: [hole(4094, 0), hole(4095, 500_000)] }] }))).toEqual([
      'silhouette-too-large',
    ]);
  });

  it('accepts a coordinate of exactly 1e9 and refuses 1e9 + 1', () => {
    const edge = 1e9;
    expect(validateSilhouette({ regions: [{ outer: square(edge - 10, edge - 10, 10), holes: [] }] })).toEqual([]);
    expect(codes(validateSilhouette({ regions: [{ outer: square(edge - 9, edge - 10, 10), holes: [] }] }))).toEqual([
      'ring-vertex-out-of-range',
    ]);
  });
});

describe('contacts whose bounding boxes only touch are still conflicts', () => {
  it('refuses two squares that share one corner, and a ring that touches itself at a vertex', () => {
    expect(
      codes(
        validateSilhouette({
          regions: [
            { outer: square(0, 0, 4), holes: [] },
            { outer: square(4, 4, 4), holes: [] },
          ],
        })
      )
    ).toEqual(['ring-intersection']);
    expect(
      codes(
        validateSilhouette({
          regions: [
            { outer: square(0, 0, 4), holes: [] },
            { outer: square(4, 0, 4), holes: [] },
          ],
        })
      )
    ).toEqual(['ring-intersection']);
    // two triangles joined at (4, 4): the vertex is both the last point of one lobe and the first of the next
    const bowTie: Point2[] = [
      { x: 0, y: 0 },
      { x: 4, y: 4 },
      { x: 8, y: 0 },
      { x: 8, y: 8 },
      { x: 4, y: 4 },
      { x: 0, y: 8 },
    ];
    expect(codes(validateSilhouette({ regions: [{ outer: bowTie, holes: [] }] }))).toEqual(['ring-self-intersection']);
  });

  it('accepts a hole whose edge is parallel to and clear of the outer ring, and refuses one that touches it', () => {
    expect(validateSilhouette({ regions: [{ outer: square(0, 0, 10), holes: [square(1, 1, 3, true)] }] })).toEqual([]);
    expect(
      codes(validateSilhouette({ regions: [{ outer: square(0, 0, 10), holes: [square(0, 1, 3, true)] }] }))
    ).toEqual(['ring-intersection']);
  });
});

describe('collinear edges that do not meet are not conflicts', () => {
  it('accepts a notched ring and two squares whose sides lie on one line with a gap', () => {
    const notched: Point2[] = [
      { x: 0, y: 0 },
      { x: 10, y: 0 },
      { x: 10, y: 10 },
      { x: 6, y: 10 },
      { x: 6, y: 5 },
      { x: 4, y: 5 },
      { x: 4, y: 10 },
      { x: 0, y: 10 },
    ];
    expect(validateSilhouette({ regions: [{ outer: notched, holes: [] }] })).toEqual([]);
    expect(
      validateSilhouette({
        regions: [
          { outer: square(0, 0, 4), holes: [] },
          { outer: square(6, 0, 4), holes: [] },
        ],
      })
    ).toEqual([]);
  });
});

describe('a hole is never counted as nested inside itself', () => {
  it('accepts a hole whose first vertex is its leftmost point', () => {
    const hole: Point2[] = [
      { x: 2, y: 5 },
      { x: 6, y: 7 },
      { x: 6, y: 3 },
    ];
    expect(areaTwiceExact(hole)).toBeLessThan(0n);
    expect(validateSilhouette({ regions: [{ outer: square(0, 0, 10), holes: [hole] }] })).toEqual([]);
  });
});

describe('structural issues are kept beside the one topology failure', () => {
  it('reports a wrong winding together with a crossing, and a short ring together with the work limit', () => {
    expect(
      codes(
        validateSilhouette({
          regions: [
            { outer: square(0, 0, 4, true), holes: [] },
            { outer: square(2, 2, 4), holes: [] },
          ],
        })
      )
    ).toEqual(['wrong-ring-orientation', 'ring-intersection']);
    const comb = (teeth: number): Point2[] => {
      const points: Point2[] = [];
      const add = (x: number, y: number) => points.push({ x: x - y, y: x + y });
      for (let i = 0; i < teeth; i += 1) {
        add(0, i * 2);
        add(10000, i * 2);
        add(10000, i * 2 + 1);
        add(0, i * 2 + 1);
      }
      add(-1, teeth * 2 - 1);
      add(-1, 0);
      return points;
    };
    const short: Point2[] = [
      { x: 100_000, y: 100_000 },
      { x: 100_001, y: 100_001 },
    ];
    expect(
      codes(
        validateSilhouette({
          regions: [
            { outer: comb(1500), holes: [] },
            { outer: short, holes: [] },
          ],
        })
      )
    ).toEqual(['ring-too-few-vertices', 'topology-budget']);
  });
});

describe('silhouette topology against an exact oracle', () => {
  const star = (
    random: () => number,
    cx: number,
    cy: number,
    radius: number,
    count: number,
    clockwise: boolean
  ): Point2[] => {
    const ring = Array.from({ length: count }, (_, i) => {
      const angle = (2 * Math.PI * (i + 0.15 + 0.7 * random())) / count;
      const r = Math.max(1, Math.round(radius * (0.55 + 0.45 * random())));
      return { x: cx + Math.round(r * Math.cos(angle)), y: cy + Math.round(r * Math.sin(angle)) };
    });
    return clockwise ? ring.reverse() : ring;
  };
  const nesting = (random: () => number): Region[] => {
    const s = between2(random, 1, 3);
    const sq = (x: number, y: number, size: number, clockwise: boolean) => square(x * s, y * s, size * s, clockwise);
    const outer = sq(0, 0, 40, false);
    switch (between2(random, 0, 6)) {
      case 0:
        return [{ outer, holes: [sq(4, 4, 30, true), sq(10, 10, 10, true)] }];
      case 1:
        return [
          { outer, holes: [sq(4, 4, 30, true)] },
          { outer: sq(8, 8, 10, false), holes: [] },
        ];
      case 2:
        return [
          { outer, holes: [sq(4, 4, 30, true)] },
          { outer: sq(8, 8, 20, false), holes: [sq(10, 10, 6, true)] },
          { outer: sq(12, 12, 2, false), holes: [] },
        ];
      case 3:
        return [
          { outer, holes: [] },
          { outer: sq(8, 8, 10, false), holes: [] },
        ];
      case 4:
        return [
          { outer, holes: [sq(4, 4, 30, true)] },
          { outer: sq(8, 8, 20, false), holes: [] },
          { outer: sq(12, 12, 4, false), holes: [] },
        ];
      case 5:
        return [{ outer, holes: [sq(4, 4, 10, true), sq(20, 20, 10, true)] }];
      default:
        return [
          { outer, holes: [sq(4, 4, 10, true)] },
          { outer: sq(14, 4, 10, false), holes: [] },
        ];
    }
  };
  const stars = (random: () => number): Region[] =>
    Array.from({ length: between2(random, 1, 4) }, () => {
      const cx = between2(random, 0, 30);
      const cy = between2(random, 0, 30);
      const radius = between2(random, 4, 20);
      return {
        outer: star(random, cx, cy, radius, between2(random, 3, 8), false),
        holes: Array.from({ length: between2(random, 0, 2) }, () =>
          star(
            random,
            cx + between2(random, -3, 3),
            cy + between2(random, -3, 3),
            Math.max(2, Math.floor(radius / between2(random, 2, 5))),
            between2(random, 3, 6),
            true
          )
        ),
      };
    });

  it(`accepts exactly what exact arithmetic accepts on ${SEEDS * 2} seeded configurations`, () => {
    let valid = 0;
    let invalid = 0;
    for (let seed = 1; seed <= SEEDS * 2; seed += 1) {
      const random = generator(90_000 + seed);
      const regions = seed % 2 === 0 ? nesting(random) : stars(random);
      const expected = silhouetteValidExact(regions);
      const issues = validateSilhouette({ regions });
      if (expected) valid += 1;
      else invalid += 1;
      expect(issues.length === 0, `seed ${seed}: ${codes(issues).join()}`).toBe(expected);
    }
    expect(valid).toBeGreaterThan(SEEDS / 4);
    expect(invalid).toBeGreaterThan(SEEDS / 4);
  });
});
