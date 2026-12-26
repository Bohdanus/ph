import type { Point2, PuppetWarpIssue, TriangleMesh } from './puppet-warp-arap.ts';

export const MAX_TOPOLOGY_PAIRS = 4_000_000;

export type Bounds = Readonly<{ minX: number; minY: number; maxX: number; maxY: number }>;

export function boundsOf(points: readonly Point2[]): Bounds {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const { x, y } of points) {
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  }
  return { minX, minY, maxX, maxY };
}

export const triangleCross = (a: Point2, b: Point2, c: Point2): number =>
  (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);

/** Examine overlapping bounds along the sparser axis, with a work limit even for diagonal or nested shapes. */
export function firstBoundsConflict<T extends { bounds: Bounds }>(
  entries: T[],
  mode: 'closed' | 'interior',
  conflicts: (a: T, b: T) => boolean
): [T, T] | 'budget' | null {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let totalWidth = 0;
  let totalHeight = 0;
  for (const { bounds } of entries) {
    minX = Math.min(minX, bounds.minX);
    minY = Math.min(minY, bounds.minY);
    maxX = Math.max(maxX, bounds.maxX);
    maxY = Math.max(maxY, bounds.maxY);
    totalWidth += bounds.maxX - bounds.minX;
    totalHeight += bounds.maxY - bounds.minY;
  }
  const sweepY = totalWidth * (maxY - minY) > totalHeight * (maxX - minX);
  const start = sweepY ? 'minY' : 'minX';
  const end = sweepY ? 'maxY' : 'maxX';
  const otherStart = sweepY ? 'minX' : 'minY';
  const otherEnd = sweepY ? 'maxX' : 'maxY';
  const separated = mode === 'closed' ? (a: number, b: number) => a < b : (a: number, b: number) => a <= b;
  entries.sort((a, b) => a.bounds[start] - b.bounds[start]);

  let pairs = 0;
  for (let i = 0; i < entries.length; i += 1) {
    const a = entries[i];
    for (let j = i + 1; j < entries.length; j += 1) {
      const b = entries[j];
      if (separated(a.bounds[end], b.bounds[start])) break;
      if (++pairs > MAX_TOPOLOGY_PAIRS) return 'budget';
      if (separated(a.bounds[otherEnd], b.bounds[otherStart]) || separated(b.bounds[otherEnd], a.bounds[otherStart])) {
        continue;
      }
      if (conflicts(a, b)) return [a, b];
    }
  }
  return null;
}

type Fan = Map<number, number[]>;

function connect(fan: Fan, from: number, to: number): void {
  const neighbors = fan.get(from);
  if (neighbors) neighbors.push(to);
  else fan.set(from, [to]);
}

function disconnectedFan({ vertices, triangles }: TriangleMesh): number | undefined {
  const fans: Fan[] = Array.from({ length: vertices.length }, () => new Map());
  for (const [a, b, c] of triangles) {
    connect(fans[a], b, c);
    connect(fans[a], c, b);
    connect(fans[b], c, a);
    connect(fans[b], a, c);
    connect(fans[c], a, b);
    connect(fans[c], b, a);
  }

  for (let vertex = 0; vertex < fans.length; vertex += 1) {
    const fan = fans[vertex];
    const first = fan.keys().next().value;
    if (first === undefined) continue;
    const seen = new Set([first]);
    const pending = [first];
    while (pending.length > 0) {
      const current = pending.pop()!;
      for (const neighbor of fan.get(current)!) {
        if (seen.has(neighbor)) continue;
        seen.add(neighbor);
        pending.push(neighbor);
      }
    }
    if (seen.size !== fan.size) return vertex;
  }
}

type Corners = readonly [Point2, Point2, Point2];

/** For positively wound triangles, an edge separates the interiors if all opposite points are on or outside it. */
function separatedByEdge(a: Corners, b: Corners): boolean {
  return a.some((start, index) => {
    const end = a[(index + 1) % 3];
    return b.every((point) => triangleCross(start, end, point) <= 0);
  });
}

/** The mesh must first pass the index, winding, area and edge-incidence checks. */
export function restMeshTopologyIssue(mesh: TriangleMesh): PuppetWarpIssue | undefined {
  const vertex = disconnectedFan(mesh);
  if (vertex !== undefined) {
    return { code: 'non-manifold-vertex', index: vertex, message: `vertex ${vertex} joins disconnected triangle fans` };
  }

  const entries = mesh.triangles.map(([a, b, c], index) => {
    const points = [mesh.vertices[a], mesh.vertices[b], mesh.vertices[c]] as const;
    return { index, points, bounds: boundsOf(points) };
  });
  const result = firstBoundsConflict(
    entries,
    'interior',
    (a, b) => !separatedByEdge(a.points, b.points) && !separatedByEdge(b.points, a.points)
  );
  if (result === 'budget') {
    return { code: 'topology-budget', message: `rest mesh requires more than ${MAX_TOPOLOGY_PAIRS} pair checks` };
  }
  if (result) {
    const a = Math.min(result[0].index, result[1].index);
    const b = Math.max(result[0].index, result[1].index);
    return { code: 'overlapping-triangles', index: b, message: `rest triangles ${a} and ${b} overlap` };
  }
}
