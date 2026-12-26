/**
 * Puppet Warp reference model and as-rigid-as-possible (ARAP) oracle (PEWORK-189 / PH-33-S02).
 *
 * Dependency-free float64 reference. It is NOT wired into any tool, store or renderer. It exists to
 * define the valid-input model and to be the oracle that a later sparse, pre-factored solver is
 * checked against. Dense linear algebra, so it is only meant for tiny meshes (tens to a few hundred
 * vertices). Mesh generation from an alpha silhouette (constrained Delaunay) is out of scope here;
 * only the inputs it consumes are modelled and validated.
 *
 * Method: local-global ARAP surface-style optimisation in 2D (Sorkine and Alexa 2007, "As-Rigid-As-
 * Possible Surface Modeling") with cotangent edge weights. Igarashi, Moscovich and Hughes 2005
 * ("As-Rigid-As-Possible Shape Manipulation") is the puppet-pin formulation this serves. The 2D local
 * step has a closed form, so no SVD is needed.
 *
 * Conventions:
 * - Coordinates are layer pixels. A valid triangle has a strictly positive signed area, that is
 *   cross(b - a, c - a) > 0 in the raw coordinates, whatever the axis direction means on screen.
 * - Pins are vertex-indexed and exact: a pinned vertex is assigned its target and never solved.
 * - A connected component with no pin is held at its rest positions. A component with one pin is a
 *   pure translation. A component with two or more pins is deformed.
 */

import {
  MAX_TOPOLOGY_PAIRS,
  boundsOf,
  firstBoundsConflict,
  restMeshTopologyIssue,
  triangleCross,
} from './puppet-warp-topology.ts';

export type Point2 = Readonly<{ x: number; y: number }>;

/** Vertex indices of one triangle, with strictly positive signed area. */
export type Triangle = readonly [number, number, number];

export type TriangleMesh = Readonly<{
  vertices: readonly Point2[];
  triangles: readonly Triangle[];
}>;

/** A pin on an existing mesh vertex. `target` is where that vertex must end up. */
export type PuppetPin = Readonly<{ vertex: number; target: Point2 }>;

/**
 * A pin as the user places it: `at` is a point in rest space, `to` is where that point is dragged.
 * It resolves to the nearest vertex of the containing triangle; the vertex target is its rest
 * position plus the drag displacement `to - at`.
 */
export type PinRequest = Readonly<{ at: Point2; to: Point2 }>;

export type MeshIssueCode =
  | 'empty-mesh'
  | 'mesh-too-large'
  | 'non-finite-vertex'
  | 'vertex-out-of-range'
  | 'triangle-index-out-of-range'
  | 'repeated-vertex-in-triangle'
  | 'degenerate-triangle'
  | 'inverted-triangle'
  | 'duplicate-triangle'
  | 'non-manifold-edge'
  | 'unreferenced-vertex'
  | 'non-manifold-vertex'
  | 'overlapping-triangles'
  | 'topology-budget';

export type PinIssueCode =
  | 'no-pins'
  | 'too-many-pins'
  | 'pin-vertex-out-of-range'
  | 'non-finite-pin-target'
  | 'pin-target-out-of-range'
  | 'duplicate-pin'
  | 'pin-search-budget'
  | 'pin-outside-mesh'
  | 'non-finite-pin-request';

export type SilhouetteIssueCode =
  | 'no-regions'
  | 'silhouette-too-large'
  | 'ring-vertex-out-of-range'
  | 'nested-holes'
  | 'overlapping-regions'
  | 'topology-budget'
  | 'ring-too-few-vertices'
  | 'non-finite-ring-vertex'
  | 'repeated-ring-vertex'
  | 'zero-area-ring'
  | 'wrong-ring-orientation'
  | 'ring-self-intersection'
  | 'ring-intersection'
  | 'hole-outside-outer'
  | 'invalid-alpha-mask'
  | 'empty-alpha-mask';

export type OptionIssueCode = 'invalid-option' | 'invalid-initial-positions';

export type PuppetWarpIssueCode = MeshIssueCode | PinIssueCode | SilhouetteIssueCode | OptionIssueCode;

export type PuppetWarpIssue = Readonly<{
  code: PuppetWarpIssueCode;
  message: string;
  /** Index of the offending vertex, triangle, pin, region or ring, when one applies. */
  index?: number;
}>;

export class PuppetWarpValidationError extends Error {
  readonly issues: readonly PuppetWarpIssue[];

  constructor(issues: readonly PuppetWarpIssue[]) {
    super(
      `Puppet Warp input is invalid: ${issues
        .slice(0, 5)
        .map((issue) => `${issue.code} (${issue.message})`)
        .join('; ')}${issues.length > 5 ? `; and ${issues.length - 5} more` : ''}`
    );
    this.name = 'PuppetWarpValidationError';
    this.issues = issues;
  }
}

const DEFAULT_MIN_RELATIVE_AREA = 1e-9;
const DEFAULT_MAX_ITERATIONS = 100;
const DEFAULT_TOLERANCE = 1e-10;
const ABSOLUTE_ENERGY_FLOOR = 1e-26;
/**
 * Largest number of free (unpinned, non-held) vertices the dense oracle accepts. The dense Cholesky
 * is O(nf^3) time and O(nf^2) memory, so larger meshes need the sparse solver.
 */
export const MAX_FREE_VERTICES = 2000;
/** Largest mesh accepted, pinned and held vertices included. Checked before the mesh is read. */
export const MAX_VERTICES = 10_000;
export const MAX_TRIANGLES = 20_000;
/** Largest `maxIterations` accepted. */
export const MAX_ITERATIONS = 10_000;
/** Largest absolute vertex, pin target or warm-start coordinate, in layer pixels. */
export const MAX_COORDINATE = 1e9;
const POINT_LOCATION_TOLERANCE = 1e-9;
const MAX_PIN_TRIANGLE_CHECKS = 4_000_000;
const ROTATION_DEGENERATE_EPSILON = 1e-300;

const isFinitePoint = (point: Point2): boolean => Number.isFinite(point.x) && Number.isFinite(point.y);

const isInRange = (point: Point2): boolean =>
  Math.abs(point.x) <= MAX_COORDINATE && Math.abs(point.y) <= MAX_COORDINATE;

const cross2 = (ax: number, ay: number, bx: number, by: number): number => ax * by - ay * bx;

// ---------------------------------------------------------------------------------------------
// Mesh validation
// ---------------------------------------------------------------------------------------------

export type MeshValidationOptions = Readonly<{
  /**
   * A triangle is degenerate when |cross| <= minRelativeArea * (longest edge)^2. This is a
   * scale-free sliver test (height over base). Default 1e-9.
   */
  minRelativeArea?: number;
}>;

/**
 * Checks the rest mesh, then reports its first vertex-fan or positive-area overlap issue.
 * Shared boundary edges are valid. A mesh that exceeds the topology work limit is refused.
 */
export function validateMesh(mesh: TriangleMesh, options: MeshValidationOptions = {}): PuppetWarpIssue[] {
  const minRelativeArea = options.minRelativeArea ?? DEFAULT_MIN_RELATIVE_AREA;
  const issues: PuppetWarpIssue[] = [];
  const { vertices, triangles } = mesh;

  if (vertices.length > MAX_VERTICES || triangles.length > MAX_TRIANGLES) {
    return [
      {
        code: 'mesh-too-large',
        message: `mesh has ${vertices.length} vertices and ${triangles.length} triangles, the limits are ${MAX_VERTICES} and ${MAX_TRIANGLES}`,
      },
    ];
  }
  if (!(minRelativeArea >= 0) || !Number.isFinite(minRelativeArea)) {
    issues.push({ code: 'invalid-option', message: 'minRelativeArea must be a finite number >= 0' });
  }

  if (vertices.length === 0 || triangles.length === 0) {
    issues.push({ code: 'empty-mesh', message: 'mesh needs at least one vertex and one triangle' });
  }

  const finiteVertex: boolean[] = [];
  for (let i = 0; i < vertices.length; i += 1) {
    const finite = isFinitePoint(vertices[i]);
    const ok = finite && isInRange(vertices[i]);
    finiteVertex.push(ok);
    if (!ok) {
      issues.push({
        code: finite ? 'vertex-out-of-range' : 'non-finite-vertex',
        index: i,
        message: finite
          ? `vertex ${i} has a coordinate beyond +/-${MAX_COORDINATE}`
          : `vertex ${i} has a non-finite coordinate`,
      });
    }
  }

  const referenced = new Array<boolean>(vertices.length).fill(false);
  const edgeUse = new Map<number, number>();
  const seenTriangles = new Set<string>();
  const vertexCount = vertices.length;

  for (let t = 0; t < triangles.length; t += 1) {
    const tri = triangles[t];
    let indicesOk = tri.length === 3;
    for (const v of tri) {
      if (!Number.isInteger(v) || v < 0 || v >= vertexCount) {
        indicesOk = false;
      }
    }
    if (!indicesOk) {
      issues.push({
        code: 'triangle-index-out-of-range',
        index: t,
        message: `triangle ${t} does not have three vertex indices within 0..${vertexCount - 1}`,
      });
      continue;
    }
    for (const v of tri) {
      referenced[v] = true;
    }
    if (tri[0] === tri[1] || tri[1] === tri[2] || tri[0] === tri[2]) {
      issues.push({
        code: 'repeated-vertex-in-triangle',
        index: t,
        message: `triangle ${t} repeats a vertex`,
      });
      continue;
    }

    const key = [...tri].sort((p, q) => p - q).join(',');
    if (seenTriangles.has(key)) {
      issues.push({
        code: 'duplicate-triangle',
        index: t,
        message: `triangle ${t} duplicates an earlier triangle`,
      });
    } else {
      seenTriangles.add(key);
    }

    for (let e = 0; e < 3; e += 1) {
      const a = tri[e];
      const b = tri[(e + 1) % 3];
      const lo = Math.min(a, b);
      const hi = Math.max(a, b);
      const edgeKey = lo * vertexCount + hi;
      edgeUse.set(edgeKey, (edgeUse.get(edgeKey) ?? 0) + 1);
    }

    if (!tri.every((v) => finiteVertex[v])) {
      continue;
    }
    const [pa, pb, pc] = [vertices[tri[0]], vertices[tri[1]], vertices[tri[2]]];
    const area2 = triangleCross(pa, pb, pc);
    const maxEdge2 = Math.max(
      (pb.x - pa.x) ** 2 + (pb.y - pa.y) ** 2,
      (pc.x - pb.x) ** 2 + (pc.y - pb.y) ** 2,
      (pa.x - pc.x) ** 2 + (pa.y - pc.y) ** 2
    );
    if (Math.abs(area2) <= minRelativeArea * maxEdge2) {
      issues.push({
        code: 'degenerate-triangle',
        index: t,
        message: `triangle ${t} has (near-)zero area`,
      });
    } else if (area2 < 0) {
      issues.push({
        code: 'inverted-triangle',
        index: t,
        message: `triangle ${t} has negative signed area; triangles must be wound with positive area`,
      });
    }
  }

  for (const [edgeKey, uses] of edgeUse) {
    if (uses > 2) {
      issues.push({
        code: 'non-manifold-edge',
        message: `edge ${Math.floor(edgeKey / vertexCount)}-${edgeKey % vertexCount} is shared by ${uses} triangles`,
      });
    }
  }

  for (let i = 0; i < vertices.length; i += 1) {
    if (!referenced[i]) {
      issues.push({
        code: 'unreferenced-vertex',
        index: i,
        message: `vertex ${i} belongs to no triangle`,
      });
    }
  }

  if (issues.length === 0) {
    const topologyIssue = restMeshTopologyIssue(mesh);
    if (topologyIssue) issues.push(topologyIssue);
  }
  return issues;
}

/**
 * Connected components of the mesh, linked by shared vertices. `componentOfVertex[v]` is the
 * component id; ids are assigned in order of the lowest vertex index, so they are deterministic.
 */
export function meshComponents(mesh: TriangleMesh): {
  count: number;
  componentOfVertex: number[];
} {
  const n = mesh.vertices.length;
  const parent = Array.from({ length: n }, (_, i) => i);
  const find = (v: number): number => {
    let root = v;
    while (parent[root] !== root) {
      root = parent[root];
    }
    let cursor = v;
    while (parent[cursor] !== root) {
      const next = parent[cursor];
      parent[cursor] = root;
      cursor = next;
    }
    return root;
  };
  for (const [a, b, c] of mesh.triangles) {
    const ra = find(a);
    const rb = find(b);
    const rc = find(c);
    const lo = Math.min(ra, rb, rc);
    parent[ra] = lo;
    parent[rb] = lo;
    parent[rc] = lo;
  }
  const idOfRoot = new Map<number, number>();
  const componentOfVertex = new Array<number>(n);
  for (let v = 0; v < n; v += 1) {
    const root = find(v);
    let id = idOfRoot.get(root);
    if (id === undefined) {
      id = idOfRoot.size;
      idOfRoot.set(root, id);
    }
    componentOfVertex[v] = id;
  }
  return { count: idOfRoot.size, componentOfVertex };
}

// ---------------------------------------------------------------------------------------------
// Pins
// ---------------------------------------------------------------------------------------------

const tooManyPins = (count: number): PuppetWarpIssue => ({
  code: 'too-many-pins',
  message: `${count} pins exceed the limit of ${MAX_VERTICES}`,
});

/**
 * Checks vertex-indexed pins against a mesh. At least one pin is required; two or more pins on one
 * connected component deform it, one pin translates it.
 */
export function validatePins(mesh: TriangleMesh, pins: readonly PuppetPin[]): PuppetWarpIssue[] {
  if (pins.length > MAX_VERTICES) return [tooManyPins(pins.length)];

  const issues: PuppetWarpIssue[] = [];
  if (pins.length === 0) {
    issues.push({ code: 'no-pins', message: 'at least one pin is required' });
  }
  const seen = new Set<number>();
  for (let p = 0; p < pins.length; p += 1) {
    const pin = pins[p];
    if (!Number.isInteger(pin.vertex) || pin.vertex < 0 || pin.vertex >= mesh.vertices.length) {
      issues.push({
        code: 'pin-vertex-out-of-range',
        index: p,
        message: `pin ${p} targets vertex ${pin.vertex}, outside the mesh`,
      });
      continue;
    }
    if (!isFinitePoint(pin.target)) {
      issues.push({
        code: 'non-finite-pin-target',
        index: p,
        message: `pin ${p} has a non-finite target`,
      });
    } else if (!isInRange(pin.target)) {
      issues.push({
        code: 'pin-target-out-of-range',
        index: p,
        message: `pin ${p} has a target beyond +/-${MAX_COORDINATE}`,
      });
    }
    if (seen.has(pin.vertex)) {
      issues.push({
        code: 'duplicate-pin',
        index: p,
        message: `pin ${p} duplicates an earlier pin on vertex ${pin.vertex}`,
      });
    }
    seen.add(pin.vertex);
  }
  return issues;
}

/**
 * Resolves rest-space pin requests to vertex pins. A request outside every triangle (including one
 * that falls in a hole or in the gap between regions) is reported as `pin-outside-mesh`. Triangle
 * choice is the lowest triangle index containing the point; the vertex is the nearest of that
 * triangle's corners, ties going to the lower vertex index. Two requests that resolve to one vertex
 * are reported as `duplicate-pin`. The mesh must itself be valid. A size or search-budget
 * refusal returns no pins, even if an earlier request in the batch was resolved.
 */
export function resolvePinRequests(
  mesh: TriangleMesh,
  requests: readonly PinRequest[]
): { pins: PuppetPin[]; issues: PuppetWarpIssue[] } {
  const { vertices, triangles } = mesh;
  if (vertices.length > MAX_VERTICES || triangles.length > MAX_TRIANGLES) {
    return {
      pins: [],
      issues: [
        {
          code: 'mesh-too-large',
          message: `mesh has ${vertices.length} vertices and ${triangles.length} triangles, the limits are ${MAX_VERTICES} and ${MAX_TRIANGLES}`,
        },
      ],
    };
  }
  if (requests.length > MAX_VERTICES) return { pins: [], issues: [tooManyPins(requests.length)] };

  const pins: PuppetPin[] = [];
  const issues: PuppetWarpIssue[] = [];
  if (requests.length === 0) {
    issues.push({ code: 'no-pins', message: 'at least one pin is required' });
  }
  const claimed = new Set<number>();
  let triangleChecks = 0;
  for (let r = 0; r < requests.length; r += 1) {
    const { at, to } = requests[r];
    if (!isFinitePoint(at) || !isFinitePoint(to)) {
      issues.push({
        code: 'non-finite-pin-request',
        index: r,
        message: `pin request ${r} has a non-finite coordinate`,
      });
      continue;
    }
    let found = -1;
    for (let t = 0; t < triangles.length && found < 0; t += 1) {
      if (++triangleChecks > MAX_PIN_TRIANGLE_CHECKS) {
        return {
          pins: [],
          issues: [
            {
              code: 'pin-search-budget',
              index: r,
              message: `pin requests require more than ${MAX_PIN_TRIANGLE_CHECKS} triangle checks`,
            },
          ],
        };
      }
      const [ia, ib, ic] = triangles[t];
      const a = vertices[ia];
      const b = vertices[ib];
      const c = vertices[ic];
      const area2 = triangleCross(a, b, c);
      if (!(area2 > 0)) {
        continue;
      }
      const la = cross2(b.x - at.x, b.y - at.y, c.x - at.x, c.y - at.y) / area2;
      const lb = cross2(c.x - at.x, c.y - at.y, a.x - at.x, a.y - at.y) / area2;
      const lc = cross2(a.x - at.x, a.y - at.y, b.x - at.x, b.y - at.y) / area2;
      if (la >= -POINT_LOCATION_TOLERANCE && lb >= -POINT_LOCATION_TOLERANCE && lc >= -POINT_LOCATION_TOLERANCE) {
        found = t;
      }
    }
    if (found < 0) {
      issues.push({
        code: 'pin-outside-mesh',
        index: r,
        message: `pin request ${r} is not inside any triangle`,
      });
      continue;
    }
    let best = -1;
    let bestDist = Infinity;
    for (const v of [...mesh.triangles[found]].sort((p, q) => p - q)) {
      const dist = (mesh.vertices[v].x - at.x) ** 2 + (mesh.vertices[v].y - at.y) ** 2;
      if (dist < bestDist) {
        bestDist = dist;
        best = v;
      }
    }
    if (claimed.has(best)) {
      issues.push({
        code: 'duplicate-pin',
        index: r,
        message: `pin request ${r} resolves to vertex ${best}, which an earlier pin already holds`,
      });
      continue;
    }
    claimed.add(best);
    const rest = mesh.vertices[best];
    pins.push({ vertex: best, target: { x: rest.x + (to.x - at.x), y: rest.y + (to.y - at.y) } });
  }
  return { pins, issues };
}

// ---------------------------------------------------------------------------------------------
// Silhouette (meshing input) model
// ---------------------------------------------------------------------------------------------

/**
 * One connected region of the layer silhouette. Rings are simple closed polygons given without a
 * repeated closing vertex, in layer pixel coordinates. The outer ring has positive shoelace signed
 * area and each hole negative, so the interior is on a consistent side.
 */
export type SilhouetteRegion = Readonly<{
  outer: readonly Point2[];
  holes: readonly (readonly Point2[])[];
}>;

/** Disconnected regions are separate entries; each becomes its own mesh component. */
export type SilhouetteInput = Readonly<{ regions: readonly SilhouetteRegion[] }>;

/** The raster the silhouette is extracted from: a pixel is inside when alpha > threshold. */
export type AlphaMaskInput = Readonly<{
  width: number;
  height: number;
  /** Row-major, one alpha value (0..255) per pixel. */
  alpha: ArrayLike<number>;
  threshold: number;
}>;

/**
 * Checks the alpha raster. Unlike the other `validate*` functions it returns at most one issue, the
 * first problem it meets: size or threshold, then the length, then the first value outside 0..255
 * (a bad mask can have millions of them), then `empty-alpha-mask`.
 */
export function validateAlphaMask(mask: AlphaMaskInput): PuppetWarpIssue[] {
  const issues: PuppetWarpIssue[] = [];
  const dimsOk = Number.isInteger(mask.width) && Number.isInteger(mask.height) && mask.width > 0 && mask.height > 0;
  if (!dimsOk || !(mask.threshold >= 0 && mask.threshold <= 255)) {
    issues.push({
      code: 'invalid-alpha-mask',
      message: 'width and height must be positive integers and threshold within 0..255',
    });
    return issues;
  }
  if (mask.alpha.length !== mask.width * mask.height) {
    issues.push({
      code: 'invalid-alpha-mask',
      message: `alpha has ${mask.alpha.length} entries, expected ${mask.width * mask.height}`,
    });
    return issues;
  }
  let any = false;
  for (let i = 0; i < mask.alpha.length; i += 1) {
    const a = mask.alpha[i];
    if (!(a >= 0 && a <= 255)) {
      issues.push({
        code: 'invalid-alpha-mask',
        index: i,
        message: `alpha value at ${i} is outside 0..255`,
      });
      return issues;
    }
    if (a > mask.threshold) {
      any = true;
    }
  }
  if (!any) {
    issues.push({
      code: 'empty-alpha-mask',
      message: 'no pixel is above the alpha threshold, so there is nothing to mesh',
    });
  }
  return issues;
}

const ringSignedArea = (ring: readonly Point2[]): number => {
  // Relative to the first vertex, so a small ring far from the origin keeps its precision.
  const origin = ring[0];
  if (origin === undefined) return 0;
  let sum = 0;
  for (let i = 0; i < ring.length; i += 1) {
    const a = ring[i];
    const b = ring[(i + 1) % ring.length];
    sum += (a.x - origin.x) * (b.y - origin.y) - (b.x - origin.x) * (a.y - origin.y);
  }
  return sum / 2;
};

const pointInRing = (point: Point2, ring: readonly Point2[]): boolean => {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
    const a = ring[i];
    const b = ring[j];
    if (a.y > point.y !== b.y > point.y) {
      // Compare in edge-relative coordinates to avoid rounding an absolute intersection onto the query point.
      const side = triangleCross(a, b, point);
      if (side !== 0 && side > 0 === b.y > a.y) inside = !inside;
    }
  }
  return inside;
};

const orient = (a: Point2, b: Point2, c: Point2): number => Math.sign(triangleCross(a, b, c));

const onSegment = (a: Point2, b: Point2, p: Point2): boolean =>
  Math.min(a.x, b.x) <= p.x && p.x <= Math.max(a.x, b.x) && Math.min(a.y, b.y) <= p.y && p.y <= Math.max(a.y, b.y);

/** True when closed segments ab and cd share any point (crossing, touching or overlapping). */
const segmentsIntersect = (a: Point2, b: Point2, c: Point2, d: Point2): boolean => {
  const o1 = orient(a, b, c);
  const o2 = orient(a, b, d);
  const o3 = orient(c, d, a);
  const o4 = orient(c, d, b);
  if (o1 * o2 < 0 && o3 * o4 < 0) {
    return true;
  }
  return (
    (o1 === 0 && onSegment(a, b, c)) ||
    (o2 === 0 && onSegment(a, b, d)) ||
    (o3 === 0 && onSegment(c, d, a)) ||
    (o4 === 0 && onSegment(c, d, b))
  );
};

const MAX_SILHOUETTE_VERTICES = 8192;
const MAX_SILHOUETTE_RINGS = 256;

type Contour = { points: readonly Point2[]; label: string; region: number; isHole: boolean };

type ContourEdge = {
  contour: Contour;
  index: number;
  a: Point2;
  b: Point2;
  bounds: ReturnType<typeof boundsOf>;
};

function contourEdgesConflict(a: ContourEdge, b: ContourEdge): boolean {
  if (a.contour === b.contour) {
    const n = a.contour.points.length;
    if ((a.index + 1) % n === b.index) return edgesFoldBack(a.a, a.b, b.b);
    if ((b.index + 1) % n === a.index) return edgesFoldBack(b.a, b.b, a.b);
  }
  return segmentsIntersect(a.a, a.b, b.a, b.b);
}

function edgesFoldBack(start: Point2, joint: Point2, end: Point2): boolean {
  return (
    orient(start, joint, end) === 0 &&
    (start.x - joint.x) * (end.x - joint.x) + (start.y - joint.y) * (end.y - joint.y) > 0
  );
}

function contourContainmentIssue(regions: SilhouetteInput['regions']): PuppetWarpIssue | undefined {
  for (let r = 0; r < regions.length; r += 1) {
    const { outer, holes } = regions[r];
    for (let h = 0; h < holes.length; h += 1) {
      if (!pointInRing(holes[h][0], outer)) {
        return { code: 'hole-outside-outer', index: r, message: `region ${r} hole ${h} is not inside its outer ring` };
      }
      const parent = holes.findIndex((other, index) => index !== h && pointInRing(holes[h][0], other));
      if (parent !== -1) {
        return { code: 'nested-holes', index: r, message: `region ${r} hole ${h} lies inside hole ${parent}` };
      }
    }
  }

  for (let r = 0; r < regions.length; r += 1) {
    const point = regions[r].outer[0];
    const overlap = regions.findIndex(
      (other, index) =>
        index !== r && pointInRing(point, other.outer) && !other.holes.some((hole) => pointInRing(point, hole))
    );
    if (overlap !== -1) {
      return {
        code: 'overlapping-regions',
        index: r,
        message: `region ${r} lies in the solid area of region ${overlap}`,
      };
    }
  }
}

/** Checks bounded contour input, then reports the first intersection or containment failure. */
export function validateSilhouette(input: SilhouetteInput): PuppetWarpIssue[] {
  const { regions } = input;
  if (regions.length === 0) return [{ code: 'no-regions', message: 'silhouette has no region' }];

  const tooLarge: PuppetWarpIssue = {
    code: 'silhouette-too-large',
    message: `silhouette may have at most ${MAX_SILHOUETTE_RINGS} rings and ${MAX_SILHOUETTE_VERTICES} vertices`,
  };
  let rings = regions.length;
  let vertices = 0;
  if (rings > MAX_SILHOUETTE_RINGS) return [tooLarge];
  for (const { outer, holes } of regions) {
    rings += holes.length;
    if (rings > MAX_SILHOUETTE_RINGS) return [tooLarge];
    vertices += outer.length;
    for (const hole of holes) vertices += hole.length;
    if (vertices > MAX_SILHOUETTE_VERTICES) return [tooLarge];
  }

  const contours = regions.flatMap((region, r): Contour[] => [
    { points: region.outer, label: `region ${r} outer ring`, region: r, isHole: false },
    ...region.holes.map((points, h) => ({ points, label: `region ${r} hole ${h}`, region: r, isHole: true })),
  ]);
  const issues: PuppetWarpIssue[] = [];
  const usableContours: Contour[] = [];
  for (const contour of contours) {
    const { points, label, region, isHole } = contour;
    const issue = (code: SilhouetteIssueCode, message: string): PuppetWarpIssue => ({ code, index: region, message });
    if (points.length < 3) {
      issues.push(issue('ring-too-few-vertices', `${label} needs at least 3 vertices`));
      continue;
    }
    if (Array.from(points).some((point) => !point || !isFinitePoint(point))) {
      issues.push(issue('non-finite-ring-vertex', `${label} has a missing or non-finite vertex`));
      continue;
    }
    if (points.some((point) => !isInRange(point))) {
      issues.push(issue('ring-vertex-out-of-range', `${label} has a coordinate beyond +/-${MAX_COORDINATE}`));
      continue;
    }
    const repeat = points.findIndex((point, i) => {
      const next = points[(i + 1) % points.length];
      return point.x === next.x && point.y === next.y;
    });
    if (repeat !== -1) {
      issues.push(issue('repeated-ring-vertex', `${label} repeats vertex ${repeat}`));
      continue;
    }
    const area = ringSignedArea(points);
    if (area === 0) {
      issues.push(issue('zero-area-ring', `${label} has zero area`));
      continue;
    }
    if (isHole ? area > 0 : area < 0) {
      issues.push(issue('wrong-ring-orientation', `${label} has the wrong winding`));
    }
    usableContours.push(contour);
  }

  const edges = usableContours.flatMap((contour): ContourEdge[] =>
    contour.points.map((a, index) => {
      const b = contour.points[(index + 1) % contour.points.length];
      return { contour, index, a, b, bounds: boundsOf([a, b]) };
    })
  );
  const conflict = firstBoundsConflict(edges, 'closed', contourEdgesConflict);
  if (conflict === 'budget') {
    return [
      ...issues,
      { code: 'topology-budget', message: `silhouette requires more than ${MAX_TOPOLOGY_PAIRS} pair checks` },
    ];
  }
  if (conflict) {
    const [a, b] = conflict;
    const issue =
      a.contour === b.contour
        ? {
            code: 'ring-self-intersection' as const,
            message: `${a.contour.label} intersects itself between edges ${a.index} and ${b.index}`,
          }
        : { code: 'ring-intersection' as const, message: `${a.contour.label} touches or crosses ${b.contour.label}` };
    return [...issues, { ...issue, index: a.contour.region }];
  }
  if (issues.length > 0) return issues;

  // Once all ring boundaries are disjoint, a single vertex samples each containment relation.
  const containment = contourContainmentIssue(regions);
  return containment ? [containment] : [];
}

// ---------------------------------------------------------------------------------------------
// ARAP oracle
// ---------------------------------------------------------------------------------------------

type Neighbor = { vertex: number; weight: number };

/**
 * Cotangent edge weights: w_ij = 1/2 * sum of cot(angle opposite edge ij) over incident triangles.
 * The summed weight of an edge is clamped to >= 0 (standard practice for obtuse, non-Delaunay
 * triangles). This keeps the Laplacian positive semi-definite and the ARAP energy a sum of
 * non-negative terms, i.e. a valid distance to the rigid configuration.
 * Neighbour lists are sorted by vertex index for determinism.
 */
function buildAdjacency(mesh: TriangleMesh): Neighbor[][] {
  const weights = new Map<number, number>();
  const n = mesh.vertices.length;
  const add = (i: number, j: number, w: number): void => {
    const key = Math.min(i, j) * n + Math.max(i, j);
    weights.set(key, (weights.get(key) ?? 0) + w);
  };
  for (const [ia, ib, ic] of mesh.triangles) {
    const a = mesh.vertices[ia];
    const b = mesh.vertices[ib];
    const c = mesh.vertices[ic];
    const area2 = Math.abs(triangleCross(a, b, c));
    const cotAt = (p: Point2, q: Point2, r: Point2): number =>
      ((q.x - p.x) * (r.x - p.x) + (q.y - p.y) * (r.y - p.y)) / area2;
    add(ib, ic, 0.5 * cotAt(a, b, c));
    add(ic, ia, 0.5 * cotAt(b, c, a));
    add(ia, ib, 0.5 * cotAt(c, a, b));
  }
  const adjacency: Neighbor[][] = Array.from({ length: n }, () => []);
  for (const [key, rawWeight] of weights) {
    const weight = Math.max(rawWeight, 0);
    const i = Math.floor(key / n);
    const j = key % n;
    adjacency[i].push({ vertex: j, weight });
    adjacency[j].push({ vertex: i, weight });
  }
  for (const list of adjacency) {
    list.sort((p, q) => p.vertex - q.vertex);
  }
  return adjacency;
}

/**
 * Per-vertex optimal rotation (cos, sin) for the current positions: the closed-form 2D minimiser of
 * sum_j w_ij |e'_ij - R e_ij|^2 over proper rotations R. With S = sum w e e'^T the maximiser of
 * tr(R S) is theta = atan2(S01 - S10, S00 + S11). Valid for signed weights, because |R e| = |e|.
 */
function localRotations(
  adjacency: readonly Neighbor[][],
  rest: readonly Point2[],
  current: Float64Array
): { cos: Float64Array; sin: Float64Array } {
  const n = rest.length;
  const cos = new Float64Array(n);
  const sin = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    let s00 = 0;
    let s01 = 0;
    let s10 = 0;
    let s11 = 0;
    for (const { vertex: j, weight } of adjacency[i]) {
      const ex = rest[i].x - rest[j].x;
      const ey = rest[i].y - rest[j].y;
      const fx = current[2 * i] - current[2 * j];
      const fy = current[2 * i + 1] - current[2 * j + 1];
      s00 += weight * ex * fx;
      s01 += weight * ex * fy;
      s10 += weight * ey * fx;
      s11 += weight * ey * fy;
    }
    const c = s00 + s11;
    const s = s01 - s10;
    const norm = Math.hypot(c, s);
    if (norm > ROTATION_DEGENERATE_EPSILON) {
      cos[i] = c / norm;
      sin[i] = s / norm;
    } else {
      cos[i] = 1;
      sin[i] = 0;
    }
  }
  return { cos, sin };
}

function energyWithRotations(
  adjacency: readonly Neighbor[][],
  rest: readonly Point2[],
  current: Float64Array,
  rotations: { cos: Float64Array; sin: Float64Array }
): number {
  let energy = 0;
  for (let i = 0; i < rest.length; i += 1) {
    const c = rotations.cos[i];
    const s = rotations.sin[i];
    for (const { vertex: j, weight } of adjacency[i]) {
      const ex = rest[i].x - rest[j].x;
      const ey = rest[i].y - rest[j].y;
      const rx = c * ex - s * ey;
      const ry = s * ex + c * ey;
      const dx = current[2 * i] - current[2 * j] - rx;
      const dy = current[2 * i + 1] - current[2 * j + 1] - ry;
      energy += weight * (dx * dx + dy * dy);
    }
  }
  return energy;
}

const toFlat = (points: readonly Point2[]): Float64Array => {
  const out = new Float64Array(points.length * 2);
  points.forEach((p, i) => {
    out[2 * i] = p.x;
    out[2 * i + 1] = p.y;
  });
  return out;
};

/**
 * ARAP energy of a deformed configuration: sum over vertices i and neighbours j of
 * w_ij |e'_ij - R_i e_ij|^2 with each R_i the optimal rotation for those positions. Zero for any
 * rigid motion of the whole mesh (in exact arithmetic). The mesh must be valid.
 */
export function arapEnergy(mesh: TriangleMesh, positions: readonly Point2[]): number {
  if (positions.length !== mesh.vertices.length) {
    throw new PuppetWarpValidationError([
      {
        code: 'invalid-initial-positions',
        message: `positions has ${positions.length} entries, mesh has ${mesh.vertices.length} vertices`,
      },
    ]);
  }
  const adjacency = buildAdjacency(mesh);
  const flat = toFlat(positions);
  return energyWithRotations(adjacency, mesh.vertices, flat, localRotations(adjacency, mesh.vertices, flat));
}

/**
 * Fold-over detection: indices of triangles whose signed area under `positions` is not strictly
 * positive, that is, flipped or collapsed relative to the rest orientation.
 */
export function findFoldedTriangles(mesh: TriangleMesh, positions: readonly Point2[]): number[] {
  const folded: number[] = [];
  mesh.triangles.forEach(([a, b, c], t) => {
    if (!(triangleCross(positions[a], positions[b], positions[c]) > 0)) {
      folded.push(t);
    }
  });
  return folded;
}

/** In-place dense Cholesky factorisation A = L L^T (lower triangle of `a`, row-major n x n). */
function choleskyFactor(a: Float64Array, n: number): boolean {
  for (let j = 0; j < n; j += 1) {
    let diag = a[j * n + j];
    for (let k = 0; k < j; k += 1) {
      diag -= a[j * n + k] * a[j * n + k];
    }
    if (!(diag > 0) || !Number.isFinite(diag)) {
      return false;
    }
    const pivot = Math.sqrt(diag);
    a[j * n + j] = pivot;
    for (let i = j + 1; i < n; i += 1) {
      let sum = a[i * n + j];
      for (let k = 0; k < j; k += 1) {
        sum -= a[i * n + k] * a[j * n + k];
      }
      a[i * n + j] = sum / pivot;
    }
  }
  return true;
}

function choleskySolve(l: Float64Array, n: number, rhs: Float64Array): void {
  for (let i = 0; i < n; i += 1) {
    let sum = rhs[i];
    for (let k = 0; k < i; k += 1) {
      sum -= l[i * n + k] * rhs[k];
    }
    rhs[i] = sum / l[i * n + i];
  }
  for (let i = n - 1; i >= 0; i -= 1) {
    let sum = rhs[i];
    for (let k = i + 1; k < n; k += 1) {
      sum -= l[k * n + i] * rhs[k];
    }
    rhs[i] = sum / l[i * n + i];
  }
}

export type SolveOptions = Readonly<{
  /** Maximum local-global iterations, at most `MAX_ITERATIONS`. Default 100. */
  maxIterations?: number;
  /** Lower the size limits. Each defaults to, and cannot exceed, the exported constant. */
  maxFreeVertices?: number;
  maxVertices?: number;
  maxTriangles?: number;
  /**
   * Stop when the energy decrease of one iteration is at most `tolerance` times the previous
   * energy. In [0, 1); 1 or more would accept any decrease. Default 1e-10.
   */
  tolerance?: number;
  /**
   * Warm start for free vertices (for example the previous drag frame). Pinned and held vertices
   * are overwritten. Default: rigid best fit of each component's pins applied to the rest shape.
   */
  initialPositions?: readonly Point2[];
}>;

export type SolveResult = Readonly<{
  positions: Point2[];
  /** ARAP energy of `positions`. */
  energy: number;
  /** Energy of the initial guess, then after each iteration; never increases beyond rounding. */
  energyHistory: number[];
  iterations: number;
  converged: boolean;
  /** Triangles with non-positive signed area in `positions`. Reported, never repaired. */
  foldedTriangles: number[];
  /** Vertices of components with no pin; they stay at their rest positions. */
  heldVertices: number[];
}>;

/**
 * Local-global ARAP solve with exact pin constraints.
 *
 * Initial guess: for each component, the rigid transform (rotation about the pin centroid, plus
 * translation) that best fits its pin rest positions to their targets, applied to the whole
 * component. With one pin this is the pure translation; if the pins moved rigidly it is already the
 * exact answer.
 *
 * Iteration: the local step picks the optimal rotation per vertex for the current positions; the
 * global step minimises the energy over the free vertices for those rotations (a dense Cholesky
 * system factored once, since the cotangent Laplacian does not change). Each half step cannot raise
 * the energy, so the history is non-increasing. This reaches a local minimum, not necessarily a
 * global one, because ARAP is non-convex in the rotations.
 *
 * Throws PuppetWarpValidationError for an invalid or oversize mesh, pins or options, and for a system
 * that fails to factorise. Running out of iterations returns `converged: false`.
 */
export function solveArap(mesh: TriangleMesh, pins: readonly PuppetPin[], options: SolveOptions = {}): SolveResult {
  const maxIterations = options.maxIterations ?? DEFAULT_MAX_ITERATIONS;
  const tolerance = options.tolerance ?? DEFAULT_TOLERANCE;
  const optionIssues: PuppetWarpIssue[] = [];
  const limit = (name: string, value: number | undefined, fallback: number, ceiling = fallback): number => {
    const chosen = value ?? fallback;
    if (Number.isInteger(chosen) && chosen >= 0 && chosen <= ceiling) {
      return chosen;
    }
    optionIssues.push({ code: 'invalid-option', message: `${name} must be an integer in 0..${ceiling}` });
    return fallback;
  };
  limit('maxIterations', maxIterations, DEFAULT_MAX_ITERATIONS, MAX_ITERATIONS);
  const maxFreeVertices = limit('maxFreeVertices', options.maxFreeVertices, MAX_FREE_VERTICES);
  const maxVertices = limit('maxVertices', options.maxVertices, MAX_VERTICES);
  const maxTriangles = limit('maxTriangles', options.maxTriangles, MAX_TRIANGLES);
  if (!(tolerance >= 0 && tolerance < 1)) {
    optionIssues.push({ code: 'invalid-option', message: 'tolerance must be >= 0 and < 1' });
  }

  // Sizes first: nothing below may read or allocate in proportion to an oversize input.
  const n = mesh.vertices.length;
  if (n > maxVertices || mesh.triangles.length > maxTriangles) {
    throw new PuppetWarpValidationError([
      {
        code: 'mesh-too-large',
        message: `mesh has ${n} vertices and ${mesh.triangles.length} triangles, the limits are ${maxVertices} and ${maxTriangles}`,
      },
    ]);
  }
  if (pins.length > MAX_VERTICES) {
    throw new PuppetWarpValidationError([tooManyPins(pins.length)]);
  }

  const initial = options.initialPositions;
  // Array.from turns holes into undefined; `every` on the array itself would skip them.
  if (initial && (initial.length !== n || !Array.from(initial).every((p) => p && isFinitePoint(p) && isInRange(p)))) {
    optionIssues.push({
      code: 'invalid-initial-positions',
      message: `initialPositions must have ${n} finite points within +/-${MAX_COORDINATE}`,
    });
  }
  const issues = [...validateMesh(mesh), ...validatePins(mesh, pins), ...optionIssues];
  if (issues.length > 0) {
    throw new PuppetWarpValidationError(issues);
  }

  const { count: componentCount, componentOfVertex } = meshComponents(mesh);
  const pinOfVertex = new Map<number, Point2>(pins.map((pin) => [pin.vertex, pin.target]));
  const pinsOfComponent: PuppetPin[][] = Array.from({ length: componentCount }, () => []);
  for (const pin of pins) {
    pinsOfComponent[componentOfVertex[pin.vertex]].push(pin);
  }

  // Free vertices are the unpinned ones of pinned components; they size the dense system.
  let freeCount = 0;
  for (let v = 0; v < n; v += 1) {
    if (!pinOfVertex.has(v) && pinsOfComponent[componentOfVertex[v]].length > 0) {
      freeCount += 1;
    }
  }
  if (freeCount > maxFreeVertices) {
    throw new PuppetWarpValidationError([
      {
        code: 'invalid-option',
        message: `${freeCount} free vertices exceed the dense oracle limit of ${maxFreeVertices}`,
      },
    ]);
  }
  const adjacency = buildAdjacency(mesh);

  // Fixed vertices: pinned ones (at their target) and all vertices of pin-less components (at rest).
  const current = toFlat(mesh.vertices);
  const heldVertices: number[] = [];
  const isFixed = new Array<boolean>(n).fill(false);
  const rigidOfComponent = pinsOfComponent.map((componentPins) => {
    if (componentPins.length === 0) {
      return null;
    }
    let rcx = 0;
    let rcy = 0;
    let tcx = 0;
    let tcy = 0;
    for (const pin of componentPins) {
      rcx += mesh.vertices[pin.vertex].x;
      rcy += mesh.vertices[pin.vertex].y;
      tcx += pin.target.x;
      tcy += pin.target.y;
    }
    rcx /= componentPins.length;
    rcy /= componentPins.length;
    tcx /= componentPins.length;
    tcy /= componentPins.length;
    let dot = 0;
    let crs = 0;
    for (const pin of componentPins) {
      const ax = mesh.vertices[pin.vertex].x - rcx;
      const ay = mesh.vertices[pin.vertex].y - rcy;
      const bx = pin.target.x - tcx;
      const by = pin.target.y - tcy;
      dot += ax * bx + ay * by;
      crs += cross2(ax, ay, bx, by);
    }
    const norm = Math.hypot(dot, crs);
    const cos = norm > ROTATION_DEGENERATE_EPSILON ? dot / norm : 1;
    const sin = norm > ROTATION_DEGENERATE_EPSILON ? crs / norm : 0;
    return { rcx, rcy, tcx, tcy, cos, sin };
  });

  for (let v = 0; v < n; v += 1) {
    const rigid = rigidOfComponent[componentOfVertex[v]];
    const target = pinOfVertex.get(v);
    if (target) {
      isFixed[v] = true;
      current[2 * v] = target.x;
      current[2 * v + 1] = target.y;
    } else if (!rigid) {
      isFixed[v] = true;
      heldVertices.push(v);
    } else if (initial) {
      current[2 * v] = initial[v].x;
      current[2 * v + 1] = initial[v].y;
    } else {
      const dx = mesh.vertices[v].x - rigid.rcx;
      const dy = mesh.vertices[v].y - rigid.rcy;
      current[2 * v] = rigid.cos * dx - rigid.sin * dy + rigid.tcx;
      current[2 * v + 1] = rigid.sin * dx + rigid.cos * dy + rigid.tcy;
    }
  }

  const freeIndex = new Int32Array(n).fill(-1);
  const freeVertices: number[] = [];
  for (let v = 0; v < n; v += 1) {
    if (!isFixed[v]) {
      freeIndex[v] = freeVertices.length;
      freeVertices.push(v);
    }
  }
  const nf = freeVertices.length;

  let factor: Float64Array | null = null;
  if (nf > 0) {
    factor = new Float64Array(nf * nf);
    for (const v of freeVertices) {
      const row = freeIndex[v];
      for (const { vertex: j, weight } of adjacency[v]) {
        factor[row * nf + row] += weight;
        if (freeIndex[j] >= 0) {
          factor[row * nf + freeIndex[j]] -= weight;
        }
      }
    }
    if (!choleskyFactor(factor, nf)) {
      throw new PuppetWarpValidationError([
        {
          code: 'degenerate-triangle',
          message: 'the reduced system is not positive definite; the mesh is numerically degenerate (slivers)',
        },
      ]);
    }
  }

  let rotations = localRotations(adjacency, mesh.vertices, current);
  let energy = energyWithRotations(adjacency, mesh.vertices, current, rotations);
  const energyHistory = [energy];
  let restScale = 0;
  for (let i = 0; i < n; i += 1) {
    for (const { vertex: j, weight } of adjacency[i]) {
      restScale +=
        weight * ((mesh.vertices[i].x - mesh.vertices[j].x) ** 2 + (mesh.vertices[i].y - mesh.vertices[j].y) ** 2);
    }
  }
  const floor = ABSOLUTE_ENERGY_FLOOR * Math.max(Math.abs(restScale), 1);

  let iterations = 0;
  // Energy is >= 0 (weights are clamped), so a value at or below the floor is truly zero.
  let converged = nf === 0 || (Number.isFinite(energy) && energy <= floor);
  while (!converged && iterations < maxIterations) {
    // Global step: rotations fixed, minimise over free vertices.
    const rhsX = new Float64Array(nf);
    const rhsY = new Float64Array(nf);
    for (const v of freeVertices) {
      const row = freeIndex[v];
      let bx = 0;
      let by = 0;
      for (const { vertex: j, weight } of adjacency[v]) {
        const ex = mesh.vertices[v].x - mesh.vertices[j].x;
        const ey = mesh.vertices[v].y - mesh.vertices[j].y;
        const cAvg = 0.5 * (rotations.cos[v] + rotations.cos[j]);
        const sAvg = 0.5 * (rotations.sin[v] + rotations.sin[j]);
        bx += weight * (cAvg * ex - sAvg * ey);
        by += weight * (sAvg * ex + cAvg * ey);
        if (freeIndex[j] < 0) {
          bx += weight * current[2 * j];
          by += weight * current[2 * j + 1];
        }
      }
      rhsX[row] = bx;
      rhsY[row] = by;
    }
    if (factor) {
      choleskySolve(factor, nf, rhsX);
      choleskySolve(factor, nf, rhsY);
    }
    for (const v of freeVertices) {
      current[2 * v] = rhsX[freeIndex[v]];
      current[2 * v + 1] = rhsY[freeIndex[v]];
    }

    // Local step for the new positions; the energy at this point is the one reported.
    rotations = localRotations(adjacency, mesh.vertices, current);
    const next = energyWithRotations(adjacency, mesh.vertices, current, rotations);
    iterations += 1;
    energyHistory.push(next);
    const decrease = energy - next;
    const previous = energy;
    energy = next;
    if (next <= floor || decrease <= tolerance * Math.max(Math.abs(previous), floor)) {
      converged = true;
    }
  }

  const positions: Point2[] = [];
  for (let v = 0; v < n; v += 1) {
    const pinned = pinOfVertex.get(v);
    positions.push(pinned ? { x: pinned.x, y: pinned.y } : { x: current[2 * v], y: current[2 * v + 1] });
  }

  return {
    positions,
    energy,
    energyHistory,
    iterations,
    converged,
    foldedTriangles: findFoldedTriangles(mesh, positions),
    heldVertices,
  };
}
