import { describe, expect, it } from 'vitest';
import {
  MAX_COORDINATE,
  MAX_FREE_VERTICES,
  MAX_ITERATIONS,
  MAX_TRIANGLES,
  MAX_VERTICES,
  PuppetWarpValidationError,
  arapEnergy,
  findFoldedTriangles,
  meshComponents,
  resolvePinRequests,
  solveArap,
  validateAlphaMask,
  validateMesh,
  validatePins,
  validateSilhouette,
  type Point2,
  type PinRequest,
  type PuppetPin,
  type Triangle,
  type TriangleMesh,
} from '../puppet-warp-arap.ts';

type MutableMesh = { vertices: Point2[]; triangles: Triangle[] };

/**
 * Grid of (cols x rows) quads, each split into two positive-area triangles (alternating diagonal so
 * the mesh is not biased). `skip(c, r)` removes a quad; unused vertices are dropped and reindexed.
 */
function gridMesh(
  cols: number,
  rows: number,
  options: { cell?: number; skip?: (c: number, r: number) => boolean } = {}
): MutableMesh {
  const cell = options.cell ?? 1;
  const id = (c: number, r: number): number => r * (cols + 1) + c;
  const raw: Triangle[] = [];
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      if (options.skip?.(c, r)) {
        continue;
      }
      const a = id(c, r);
      const b = id(c + 1, r);
      const d = id(c, r + 1);
      const e = id(c + 1, r + 1);
      if ((c + r) % 2 === 0) {
        raw.push([a, b, e], [a, e, d]);
      } else {
        raw.push([a, b, d], [b, e, d]);
      }
    }
  }
  const remap = new Map<number, number>();
  const vertices: Point2[] = [];
  const triangles = raw.map((tri) => {
    const mapped = tri.map((v) => {
      let m = remap.get(v);
      if (m === undefined) {
        m = vertices.length;
        remap.set(v, m);
        vertices.push({ x: (v % (cols + 1)) * cell, y: Math.floor(v / (cols + 1)) * cell });
      }
      return m;
    });
    return [mapped[0], mapped[1], mapped[2]] as Triangle;
  });
  return { vertices, triangles };
}

const vertexAt = (mesh: TriangleMesh, x: number, y: number): number =>
  mesh.vertices.findIndex((v) => v.x === x && v.y === y);

const codes = (issues: readonly { code: string }[]): string[] => issues.map((i) => i.code);

const rotateAbout = (p: Point2, center: Point2, angle: number, t: Point2): Point2 => {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const dx = p.x - center.x;
  const dy = p.y - center.y;
  return { x: c * dx - s * dy + center.x + t.x, y: s * dx + c * dy + center.y + t.y };
};

const maxDistance = (a: readonly Point2[], b: readonly Point2[]): number =>
  Math.max(...a.map((p, i) => Math.hypot(p.x - b[i].x, p.y - b[i].y)));

describe('validateMesh', () => {
  it('accepts a grid mesh, a mesh with a hole and a mesh with disconnected regions', () => {
    expect(validateMesh(gridMesh(3, 3))).toEqual([]);
    const withHole = gridMesh(3, 3, { skip: (c, r) => c === 1 && r === 1 });
    expect(validateMesh(withHole)).toEqual([]);
    const twoIslands = gridMesh(5, 1, { skip: (c) => c === 2 });
    expect(validateMesh(twoIslands)).toEqual([]);
    expect(meshComponents(twoIslands).count).toBe(2);
    expect(meshComponents(withHole).count).toBe(1);
  });

  it('rejects an empty mesh', () => {
    expect(codes(validateMesh({ vertices: [], triangles: [] }))).toContain('empty-mesh');
  });

  it('reports non-finite vertices', () => {
    const mesh = gridMesh(1, 1);
    mesh.vertices[0] = { x: Number.NaN, y: 0 };
    expect(codes(validateMesh(mesh))).toContain('non-finite-vertex');
  });

  it('reports out-of-range, fractional and repeated triangle indices', () => {
    const base = gridMesh(1, 1);
    expect(codes(validateMesh({ ...base, triangles: [[0, 1, 9], base.triangles[1]] }))).toContain(
      'triangle-index-out-of-range'
    );
    expect(codes(validateMesh({ ...base, triangles: [[0, 1, 1.5], base.triangles[1]] }))).toContain(
      'triangle-index-out-of-range'
    );
    expect(codes(validateMesh({ ...base, triangles: [[0, 1, 1], base.triangles[1]] }))).toContain(
      'repeated-vertex-in-triangle'
    );
  });

  it('reports degenerate (collinear and coincident) and inverted triangles', () => {
    const collinear: TriangleMesh = {
      vertices: [
        { x: 0, y: 0 },
        { x: 1, y: 0 },
        { x: 2, y: 0 },
      ],
      triangles: [[0, 1, 2]],
    };
    expect(codes(validateMesh(collinear))).toEqual(['degenerate-triangle']);

    const coincident: TriangleMesh = {
      vertices: [
        { x: 0, y: 0 },
        { x: 0, y: 0 },
        { x: 0, y: 0 },
      ],
      triangles: [[0, 1, 2]],
    };
    expect(codes(validateMesh(coincident))).toEqual(['degenerate-triangle']);

    const sliver: TriangleMesh = {
      vertices: [
        { x: 0, y: 0 },
        { x: 1, y: 0 },
        { x: 0.5, y: 1e-12 },
      ],
      triangles: [[0, 1, 2]],
    };
    expect(codes(validateMesh(sliver))).toEqual(['degenerate-triangle']);

    const base = gridMesh(1, 1);
    const flipped: Triangle = [base.triangles[0][0], base.triangles[0][2], base.triangles[0][1]];
    const issues = validateMesh({ ...base, triangles: [flipped, base.triangles[1]] });
    expect(issues).toEqual([expect.objectContaining({ code: 'inverted-triangle', index: 0 })]);
  });

  it('refuses slivers at the default relative area 1e-9 (scale free), and the option overrides it', () => {
    // |cross| / longest_edge^2 equals h for this triangle at any scale.
    const sliver = (h: number, scale: number): TriangleMesh => ({
      vertices: [
        { x: 0, y: 0 },
        { x: scale, y: 0 },
        { x: scale / 2, y: h * scale },
      ],
      triangles: [[0, 1, 2]],
    });
    for (const scale of [1, 1000]) {
      expect(validateMesh(sliver(2e-9, scale))).toEqual([]);
      expect(codes(validateMesh(sliver(5e-10, scale)))).toEqual(['degenerate-triangle']);
    }
    expect(validateMesh(sliver(5e-10, 1), { minRelativeArea: 1e-10 })).toEqual([]);
    expect(codes(validateMesh(sliver(2e-9, 1), { minRelativeArea: 1e-8 }))).toEqual(['degenerate-triangle']);
  });

  it('reports duplicate triangles, non-manifold edges and unreferenced vertices', () => {
    const base = gridMesh(1, 1);
    expect(codes(validateMesh({ ...base, triangles: [...base.triangles, base.triangles[0]] }))).toContain(
      'duplicate-triangle'
    );

    // Three triangles hanging off edge 0-1.
    const fan: TriangleMesh = {
      vertices: [
        { x: 0, y: 0 },
        { x: 1, y: 0 },
        { x: 0.5, y: 1 },
        { x: 0.5, y: 2 },
        { x: 0.5, y: 3 },
      ],
      triangles: [
        [0, 1, 2],
        [0, 1, 3],
        [0, 1, 4],
      ],
    };
    expect(codes(validateMesh(fan))).toContain('non-manifold-edge');

    const stray = { ...base, vertices: [...base.vertices, { x: 9, y: 9 }] };
    expect(validateMesh(stray)).toEqual([expect.objectContaining({ code: 'unreferenced-vertex', index: 4 })]);
  });
});

describe('pins', () => {
  const mesh = gridMesh(2, 2);

  it('requires at least one pin and rejects bad vertex indices, targets and duplicates', () => {
    expect(codes(validatePins(mesh, []))).toEqual(['no-pins']);
    expect(codes(validatePins(mesh, [{ vertex: 99, target: { x: 0, y: 0 } }]))).toEqual(['pin-vertex-out-of-range']);
    expect(codes(validatePins(mesh, [{ vertex: -1, target: { x: 0, y: 0 } }]))).toEqual(['pin-vertex-out-of-range']);
    expect(codes(validatePins(mesh, [{ vertex: 1, target: { x: Infinity, y: 0 } }]))).toEqual([
      'non-finite-pin-target',
    ]);
    expect(
      codes(
        validatePins(mesh, [
          { vertex: 1, target: { x: 0, y: 0 } },
          { vertex: 1, target: { x: 1, y: 1 } },
        ])
      )
    ).toEqual(['duplicate-pin']);
  });

  it('resolves a pin request to the nearest corner and keeps the drag displacement', () => {
    const { pins, issues } = resolvePinRequests(mesh, [{ at: { x: 1.9, y: 0.1 }, to: { x: 2.9, y: 1.1 } }]);
    expect(issues).toEqual([]);
    expect(pins).toEqual([{ vertex: vertexAt(mesh, 2, 0), target: { x: 3, y: 1 } }]);
  });

  it('picks the lowest containing triangle when a point lies on a shared edge', () => {
    // Two triangles share the edge (0,0)-(10,0); the point (5,0) is on it and nearer to each apex than to either end.
    const vertices: Point2[] = [
      { x: 0, y: 0 },
      { x: 10, y: 0 },
      { x: 5, y: 1 },
      { x: 5, y: -4 },
    ];
    const above: Triangle = [0, 1, 2];
    const below: Triangle = [1, 0, 3];
    expect(validateMesh({ vertices, triangles: [above, below] })).toEqual([]);
    const request = [{ at: { x: 5, y: 0 }, to: { x: 6, y: 2 } }];
    const first = resolvePinRequests({ vertices, triangles: [above, below] }, request);
    expect(first.issues).toEqual([]);
    expect(first.pins).toEqual([{ vertex: 2, target: { x: 6, y: 3 } }]);
    // The same mesh with the triangle list reversed: now the other apex wins, so it is the index, not the geometry.
    const second = resolvePinRequests({ vertices, triangles: [below, above] }, request);
    expect(second.pins).toEqual([{ vertex: 3, target: { x: 6, y: -2 } }]);
  });

  it('breaks an equal-distance tie between corners by the lowest vertex index, whatever the triangle order', () => {
    const vertices: Point2[] = [
      { x: 0, y: 0 },
      { x: 2, y: 3 },
      { x: 4, y: 0 },
    ];
    // (2,0) is the midpoint of the edge between vertices 0 and 2. Counter-clockwise, listed starting from 2.
    for (const triangle of [
      [2, 1, 0],
      [0, 2, 1],
      [1, 0, 2],
    ] as Triangle[]) {
      const { pins, issues } = resolvePinRequests({ vertices, triangles: [triangle] }, [
        { at: { x: 2, y: 0 }, to: { x: 2, y: 0 } },
      ]);
      expect(issues).toEqual([]);
      expect(pins).toEqual([{ vertex: 0, target: { x: 0, y: 0 } }]);
    }
  });

  it('reports requests outside the mesh, inside a hole, duplicates and non-finite input', () => {
    const holey = gridMesh(3, 3, { skip: (c, r) => c === 1 && r === 1 });
    const at = (x: number, y: number) => ({ at: { x, y }, to: { x, y } });
    expect(codes(resolvePinRequests(holey, [at(-1, 0.5)]).issues)).toEqual(['pin-outside-mesh']);
    expect(codes(resolvePinRequests(holey, [at(1.5, 1.5)]).issues)).toEqual(['pin-outside-mesh']);
    expect(codes(resolvePinRequests(holey, [at(0.1, 0.1), at(0.2, 0.05)]).issues)).toEqual(['duplicate-pin']);
    expect(codes(resolvePinRequests(holey, [at(Number.NaN, 0)]).issues)).toEqual(['non-finite-pin-request']);
    expect(codes(resolvePinRequests(holey, []).issues)).toEqual(['no-pins']);
  });

  it('accepts a point on a boundary edge of the mesh', () => {
    const { pins, issues } = resolvePinRequests(mesh, [{ at: { x: 0, y: 0.4 }, to: { x: 0, y: 0.4 } }]);
    expect(issues).toEqual([]);
    expect(pins[0].vertex).toBe(vertexAt(mesh, 0, 0));
  });

  it('refuses oversized pin inputs before reading their elements', () => {
    const point = { x: 0, y: 0 };
    const request = { at: point, to: point };
    expect(codes(validatePins(mesh, new Array<PuppetPin>(MAX_VERTICES + 1)))).toEqual(['too-many-pins']);
    expect(resolvePinRequests(mesh, new Array<PinRequest>(MAX_VERTICES + 1))).toMatchObject({
      pins: [],
      issues: [{ code: 'too-many-pins' }],
    });
    expect(resolvePinRequests({ ...mesh, vertices: new Array<Point2>(MAX_VERTICES + 1) }, [request])).toMatchObject({
      pins: [],
      issues: [{ code: 'mesh-too-large' }],
    });
    expect(resolvePinRequests({ ...mesh, triangles: new Array<Triangle>(MAX_TRIANGLES + 1) }, [request])).toMatchObject(
      {
        pins: [],
        issues: [{ code: 'mesh-too-large' }],
      }
    );
  });

  it('allows exactly four million triangle checks and refuses extra work without returning partial pins', () => {
    const large = gridMesh(50, 50); // 5,000 triangles, checked in full for every outside point.
    const outside = { x: -1, y: -1 };
    const nearStart = { x: 0, y: 0 };
    const misses = Array.from({ length: 800 }, () => ({ at: outside, to: outside }));
    const atLimit = resolvePinRequests(large, misses);
    expect(atLimit.pins).toEqual([]);
    expect(codes(atLimit.issues)).toEqual(Array(800).fill('pin-outside-mesh'));

    // The first request contributes one check and one pin. The next 800 would exceed the cap by one.
    const overLimit = resolvePinRequests(large, [{ at: nearStart, to: nearStart }, ...misses]);
    expect(overLimit.pins).toHaveLength(0);
    expect(overLimit.issues).toHaveLength(1);
    expect(overLimit.issues[0]).toMatchObject({ code: 'pin-search-budget', index: 800 });

    // Charge actual triangle visits, so early hits are allowed even with a large theoretical search.
    const earlyHits = Array.from({ length: 801 }, () => ({ at: nearStart, to: nearStart }));
    const early = resolvePinRequests(large, earlyHits);
    expect(early.pins).toEqual([{ vertex: vertexAt(large, 0, 0), target: nearStart }]);
    expect(codes(early.issues)).toEqual(Array(800).fill('duplicate-pin'));
  });
});

describe('rest mesh topology', () => {
  const point = (x: number, y: number): Point2 => ({ x, y });

  it('refuses crossing triangles with no contained vertex', () => {
    const mesh: TriangleMesh = {
      vertices: [point(0, 0), point(4, 0), point(2, 4), point(0, 3), point(2, -1), point(4, 3)],
      triangles: [
        [0, 1, 2],
        [3, 4, 5],
      ],
    };
    expect(codes(validateMesh(mesh))).toEqual(['overlapping-triangles']);
    expect(() => solveArap(mesh, [{ vertex: 0, target: mesh.vertices[0] }])).toThrow(PuppetWarpValidationError);
  });

  it('refuses a contained triangle and a same-side shared edge', () => {
    const vertices = [point(0, 0), point(8, 0), point(0, 8), point(1, 1), point(3, 1), point(1, 3)];
    expect(
      codes(
        validateMesh({
          vertices,
          triangles: [
            [0, 1, 2],
            [3, 4, 5],
          ],
        })
      )
    ).toEqual(['overlapping-triangles']);
    expect(
      codes(
        validateMesh({
          vertices: vertices.slice(0, 4),
          triangles: [
            [0, 1, 2],
            [0, 1, 3],
          ],
        })
      )
    ).toEqual(['overlapping-triangles']);
  });

  it('rejects a bow-tie vertex while allowing an edge-connected fan and a disconnected island', () => {
    const vertices = [point(0, 0), point(1, 0), point(0, 1), point(-1, 0), point(0, -1)];
    const mesh: TriangleMesh = {
      vertices,
      triangles: [
        [0, 1, 2],
        [0, 3, 4],
      ],
    };
    expect(validateMesh(mesh)).toMatchObject([{ code: 'non-manifold-vertex', index: 0 }]);
    expect(
      validateMesh({
        vertices,
        triangles: [
          [0, 1, 2],
          [0, 2, 3],
          [0, 3, 4],
        ],
      })
    ).toEqual([]);
    expect(validateMesh(gridMesh(3, 1, { skip: (column) => column === 1 }))).toEqual([]);
  });

  it('bounds validation of long diagonal strips without rejecting an ordinary large grid', () => {
    const vertices: Point2[] = [];
    const triangles: Triangle[] = [];
    for (let i = 0; i < 2900; i += 1) {
      const y = i * 3;
      vertices.push(point(0, y), point(10000, 10000 + y), point(10000, 10001 + y));
      triangles.push([i * 3, i * 3 + 1, i * 3 + 2]);
    }
    expect(validateMesh({ vertices: vertices.slice(0, 90), triangles: triangles.slice(0, 30) })).toEqual([]);
    expect(codes(validateMesh({ vertices, triangles }))).toEqual(['topology-budget']);
    expect(validateMesh(gridMesh(96, 96))).toEqual([]);
  });
});

describe('silhouette and alpha mask inputs', () => {
  const square = (x: number, y: number, size: number, clockwise = false): Point2[] => {
    const ring = [
      { x, y },
      { x: x + size, y },
      { x: x + size, y: y + size },
      { x, y: y + size },
    ];
    return clockwise ? ring : ring.reverse();
  };
  // shoelace: (0,0),(s,0),(s,s),(0,s) is positive, so the forward ring is the outer winding.
  const outer = (x: number, y: number, size: number) => square(x, y, size, true);
  const hole = (x: number, y: number, size: number) => square(x, y, size, false);

  it('accepts holes and disconnected regions', () => {
    expect(
      validateSilhouette({
        regions: [
          { outer: outer(0, 0, 10), holes: [hole(2, 2, 3), hole(6, 6, 2)] },
          { outer: outer(20, 0, 5), holes: [] },
        ],
      })
    ).toEqual([]);
  });

  it('rejects an empty silhouette, short, non-finite, repeated-vertex and zero-area rings', () => {
    expect(codes(validateSilhouette({ regions: [] }))).toEqual(['no-regions']);
    const pt = (x: number, y: number) => ({ x, y });
    expect(codes(validateSilhouette({ regions: [{ outer: [pt(0, 0), pt(1, 0)], holes: [] }] }))).toEqual([
      'ring-too-few-vertices',
    ]);
    expect(
      codes(
        validateSilhouette({
          regions: [{ outer: [pt(0, 0), pt(1, 0), pt(Number.NaN, 1)], holes: [] }],
        })
      )
    ).toEqual(['non-finite-ring-vertex']);
    expect(
      codes(
        validateSilhouette({
          regions: [{ outer: [...outer(0, 0, 4), pt(0, 0)], holes: [] }],
        })
      )
    ).toEqual(['repeated-ring-vertex']);
    expect(codes(validateSilhouette({ regions: [{ outer: [pt(0, 0), pt(1, 1), pt(2, 2)], holes: [] }] }))).toEqual([
      'zero-area-ring',
    ]);
  });

  it('rejects wrong winding, self-intersection, a spike, crossing rings and a hole outside its outer', () => {
    expect(codes(validateSilhouette({ regions: [{ outer: hole(0, 0, 4), holes: [] }] }))).toEqual([
      'wrong-ring-orientation',
    ]);
    expect(codes(validateSilhouette({ regions: [{ outer: outer(0, 0, 10), holes: [outer(2, 2, 3)] }] }))).toEqual([
      'wrong-ring-orientation',
    ]);

    const bowtie = [
      { x: 0, y: 0 },
      { x: 6, y: 4 },
      { x: 6, y: 0 },
      { x: 0, y: 3 },
    ];
    expect(codes(validateSilhouette({ regions: [{ outer: bowtie, holes: [] }] }))).toContain('ring-self-intersection');

    const spike = [
      { x: 0, y: 0 },
      { x: 4, y: 0 },
      { x: 8, y: 0 },
      { x: 4, y: 0 },
      { x: 4, y: 4 },
      { x: 0, y: 4 },
    ];
    expect(codes(validateSilhouette({ regions: [{ outer: spike, holes: [] }] }))).toContain('ring-self-intersection');

    expect(
      codes(
        validateSilhouette({
          regions: [
            { outer: outer(0, 0, 10), holes: [] },
            { outer: outer(5, 5, 10), holes: [] },
          ],
        })
      )
    ).toContain('ring-intersection');

    expect(
      codes(
        validateSilhouette({
          regions: [{ outer: outer(0, 0, 10), holes: [hole(20, 20, 2)] }],
        })
      )
    ).toEqual(['hole-outside-outer']);

    // Hole touching the outer boundary is rejected (a constrained triangulation needs it disjoint).
    expect(
      codes(
        validateSilhouette({
          regions: [{ outer: outer(0, 0, 10), holes: [hole(0, 2, 3)] }],
        })
      )
    ).toContain('ring-intersection');
  });

  it('validates the alpha mask', () => {
    const ok = { width: 2, height: 2, alpha: [0, 255, 0, 0], threshold: 0 };
    expect(validateAlphaMask(ok)).toEqual([]);
    expect(codes(validateAlphaMask({ ...ok, alpha: [0, 0, 0, 0] }))).toEqual(['empty-alpha-mask']);
    expect(codes(validateAlphaMask({ ...ok, alpha: [0, 1, 2] }))).toEqual(['invalid-alpha-mask']);
    expect(codes(validateAlphaMask({ ...ok, width: 0 }))).toEqual(['invalid-alpha-mask']);
    expect(codes(validateAlphaMask({ ...ok, threshold: 300 }))).toEqual(['invalid-alpha-mask']);
    expect(codes(validateAlphaMask({ ...ok, alpha: [0, 300, 0, 0] }))).toEqual(['invalid-alpha-mask']);
  });

  it('reports at most one alpha mask issue: the first problem it meets (the brief says so)', () => {
    const ok = { width: 2, height: 2, alpha: [0, 255, 0, 0], threshold: 0 };
    // Many bad values: one issue, naming the first.
    const many = validateAlphaMask({ ...ok, alpha: [300, -1, 500, Number.NaN] });
    expect(many).toHaveLength(1);
    expect(many[0]).toMatchObject({ code: 'invalid-alpha-mask', index: 0 });
    // Bad size, bad threshold and bad values together: still one issue (the size/threshold one).
    const everything = validateAlphaMask({ width: 0, height: 2.5, alpha: [300], threshold: 999 });
    expect(everything).toHaveLength(1);
    expect(everything[0].message).toMatch(/width and height/);
    // A wrong length hides the value check; the values are only looked at once the length is right.
    expect(validateAlphaMask({ ...ok, alpha: [300, 0, 0] })[0].message).toMatch(/expected 4/);
  });

  it('rejects nested holes regardless of their order', () => {
    const holes = [hole(2, 2, 10), hole(4, 4, 4)];
    for (const ordered of [holes, [...holes].reverse()]) {
      expect(codes(validateSilhouette({ regions: [{ outer: outer(0, 0, 20), holes: ordered }] }))).toEqual([
        'nested-holes',
      ]);
    }
  });

  it('rejects nested solid regions but accepts an island inside a hole', () => {
    const enclosing = { outer: outer(0, 0, 20), holes: [hole(6, 6, 10)] };
    const solidOverlap = { outer: outer(2, 2, 3), holes: [] };
    const island = { outer: outer(8, 8, 6), holes: [hole(9, 9, 3)] };
    const innerIsland = { outer: outer(10, 10, 1), holes: [] };
    for (const regions of [
      [enclosing, solidOverlap],
      [solidOverlap, enclosing],
    ]) {
      expect(codes(validateSilhouette({ regions }))).toEqual(['overlapping-regions']);
    }
    expect(validateSilhouette({ regions: [island, enclosing, innerIsland] })).toEqual([]);
  });

  it('keeps winding and containment precise for small contours near the coordinate limit', () => {
    const x = 1e9 - 10;
    const valid = { outer: outer(x, x, 10), holes: [hole(x + 2, x + 2, 1)] };
    expect(validateSilhouette({ regions: [valid] })).toEqual([]);
    expect(codes(validateSilhouette({ regions: [{ ...valid, outer: outer(x, x, 11) }] }))).toEqual([
      'ring-vertex-out-of-range',
    ]);

    const slantedOuter = [
      { x, y: 0 },
      { x: x + 1, y: 0 },
      { x: x + 1 + 2 ** -23, y: 2 },
      { x, y: 2 },
    ];
    const nearEdgeHole = [
      { x: x + 1, y: 1 },
      { x: x + 0.75, y: 0.75 },
      { x: x + 0.75, y: 1.25 },
    ];
    expect(validateSilhouette({ regions: [{ outer: slantedOuter, holes: [nearEdgeHole] }] })).toEqual([]);
  });

  it('bounds contour intersection work even when long, disjoint edges share projected bounds', () => {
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

    expect(validateSilhouette({ regions: [{ outer: comb(5), holes: [] }] })).toEqual([]);
    expect(codes(validateSilhouette({ regions: [{ outer: comb(1500), holes: [] }] }))).toEqual(['topology-budget']);
  });

  it('refuses excessive contour counts before reading any missing points', () => {
    const emptyRing = new Array<Point2>(8193);
    expect(codes(validateSilhouette({ regions: [{ outer: emptyRing, holes: [] }] }))).toEqual(['silhouette-too-large']);
    const emptyHoles = new Array<readonly Point2[]>(256);
    expect(codes(validateSilhouette({ regions: [{ outer: outer(0, 0, 20), holes: emptyHoles }] }))).toEqual([
      'silhouette-too-large',
    ]);
  });
});

describe('solveArap', () => {
  const mesh = gridMesh(4, 3, { cell: 10 });

  it('solves an obtuse (non-Delaunay) mesh: non-zero iterations, non-negative non-increasing energy, stationary', () => {
    const obtuse: TriangleMesh = {
      vertices: [
        { x: 0, y: 0 },
        { x: 10, y: 0 },
        { x: 10, y: 1 },
        { x: 0, y: 1 },
        { x: 5, y: 0.5 },
        { x: 20, y: 0.3 },
        { x: 20, y: 1.2 },
      ],
      triangles: [
        [0, 1, 4],
        [1, 2, 4],
        [2, 3, 4],
        [3, 0, 4],
        [1, 5, 2],
        [5, 6, 2],
      ],
    };
    const obtusePins: PuppetPin[] = [
      { vertex: 0, target: { x: 0, y: 0 } },
      { vertex: 3, target: { x: 0, y: 1 } },
      { vertex: 6, target: { x: 14, y: 9 } },
      { vertex: 5, target: { x: 15, y: 8 } },
    ];
    const result = solveArap(obtuse, obtusePins, { tolerance: 0, maxIterations: 5000 });
    expect(result.iterations).toBeGreaterThan(0);
    expect(result.energy).toBeGreaterThanOrEqual(0);
    for (const e of result.energyHistory) {
      expect(e).toBeGreaterThanOrEqual(0);
    }
    for (let i = 1; i < result.energyHistory.length; i += 1) {
      expect(result.energyHistory[i]).toBeLessThanOrEqual(result.energyHistory[i - 1] * (1 + 1e-9) + 1e-12);
    }
    // Numeric gradient of the (rotation-minimised) energy at the free vertices is near zero.
    const fixed = new Set(obtusePins.map((pin) => pin.vertex));
    const base = result.positions;
    let maxGradient = 0;
    for (let v = 0; v < base.length; v += 1) {
      if (fixed.has(v)) continue;
      for (const axis of ['x', 'y'] as const) {
        const h = 1e-6;
        const plus = base.map((p) => ({ ...p }));
        const minus = base.map((p) => ({ ...p }));
        plus[v][axis] += h;
        minus[v][axis] -= h;
        maxGradient = Math.max(maxGradient, Math.abs((arapEnergy(obtuse, plus) - arapEnergy(obtuse, minus)) / (2 * h)));
      }
    }
    expect(maxGradient).toBeLessThan(1e-3 * Math.max(1, result.energyHistory[0]));
    expect(result.energy).toBeLessThan(result.energyHistory[0]);
  });

  it('rejects more free vertices than MAX_FREE_VERTICES with an invalid-option error', () => {
    const side = Math.ceil(Math.sqrt(MAX_FREE_VERTICES + 2)) + 1;
    const big = gridMesh(side, side);
    expect(big.vertices.length - 1).toBeGreaterThan(MAX_FREE_VERTICES);
    try {
      solveArap(big, [{ vertex: 0, target: { x: 0, y: 0 } }]);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(PuppetWarpValidationError);
      expect(codes((error as PuppetWarpValidationError).issues)).toEqual(['invalid-option']);
    }
  });

  it('throws a validation error carrying the issues for invalid input', () => {
    expect(() => solveArap({ vertices: [], triangles: [] }, [])).toThrow(PuppetWarpValidationError);
    try {
      solveArap(mesh, []);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(PuppetWarpValidationError);
      expect(codes((error as PuppetWarpValidationError).issues)).toEqual(['no-pins']);
    }
    const dup: PuppetPin[] = [
      { vertex: 0, target: { x: 0, y: 0 } },
      { vertex: 0, target: { x: 1, y: 1 } },
    ];
    expect(() => solveArap(mesh, dup)).toThrow(/duplicate-pin/);
    expect(() => solveArap(mesh, [{ vertex: 0, target: { x: 0, y: 0 } }], { maxIterations: -1 })).toThrow(
      /invalid-option/
    );
    expect(() => solveArap(mesh, [{ vertex: 0, target: { x: 0, y: 0 } }], { initialPositions: [] })).toThrow(
      /invalid-initial-positions/
    );
    const inverted = gridMesh(1, 1);
    inverted.triangles[0] = [inverted.triangles[0][0], inverted.triangles[0][2], inverted.triangles[0][1]];
    expect(() => solveArap(inverted, [{ vertex: 0, target: { x: 0, y: 0 } }])).toThrow(/inverted-triangle/);
  });

  it('a single pin is a pure translation of the whole mesh', () => {
    const pin: PuppetPin = { vertex: vertexAt(mesh, 20, 10), target: { x: 27.5, y: -3.25 } };
    const result = solveArap(mesh, [pin]);
    const dx = 27.5 - 20;
    const dy = -3.25 - 10;
    mesh.vertices.forEach((v, i) => {
      expect(result.positions[i].x).toBeCloseTo(v.x + dx, 10);
      expect(result.positions[i].y).toBeCloseTo(v.y + dy, 10);
    });
    expect(result.energy).toBeLessThan(1e-18);
    expect(result.foldedTriangles).toEqual([]);
    expect(result.converged).toBe(true);
    expect(result.heldVertices).toEqual([]);
  });

  it('a rigid motion of all pins reproduces the rigid transform with near-zero energy', () => {
    const angle = 0.9;
    const center = { x: 17, y: 4 };
    const shift = { x: -6, y: 11 };
    const pinVerts = [vertexAt(mesh, 0, 0), vertexAt(mesh, 40, 0), vertexAt(mesh, 20, 30)];
    const pins = pinVerts.map((vertex) => ({
      vertex,
      target: rotateAbout(mesh.vertices[vertex], center, angle, shift),
    }));
    const result = solveArap(mesh, pins);
    const expected = mesh.vertices.map((v) => rotateAbout(v, center, angle, shift));
    expect(maxDistance(result.positions, expected)).toBeLessThan(1e-10);
    expect(result.energy).toBeLessThan(1e-18);
    expect(arapEnergy(mesh, expected)).toBeLessThan(1e-18);
  });

  it('two pins moved rigidly also give the exact rigid transform', () => {
    const angle = -2.2;
    const center = { x: 0, y: 0 };
    const shift = { x: 3, y: 4 };
    const pins = [vertexAt(mesh, 0, 0), vertexAt(mesh, 40, 30)].map((vertex) => ({
      vertex,
      target: rotateAbout(mesh.vertices[vertex], center, angle, shift),
    }));
    const result = solveArap(mesh, pins);
    const expected = mesh.vertices.map((v) => rotateAbout(v, center, angle, shift));
    expect(maxDistance(result.positions, expected)).toBeLessThan(1e-10);
  });

  it('a junk warm start still converges to the rigid answer for non-collinear pins', () => {
    const angle = 0.5;
    const center = { x: 20, y: 15 };
    const shift = { x: 0, y: 0 };
    const pins = [vertexAt(mesh, 0, 0), vertexAt(mesh, 40, 0), vertexAt(mesh, 0, 30)].map((vertex) => ({
      vertex,
      target: rotateAbout(mesh.vertices[vertex], center, angle, shift),
    }));
    const result = solveArap(mesh, pins, {
      initialPositions: mesh.vertices,
      maxIterations: 2000,
      tolerance: 0,
    });
    const expected = mesh.vertices.map((v) => rotateAbout(v, center, angle, shift));
    expect(maxDistance(result.positions, expected)).toBeLessThan(1e-6);
  });

  it('keeps pinned vertices exactly at their targets (bit for bit)', () => {
    const pins: PuppetPin[] = [
      { vertex: vertexAt(mesh, 0, 0), target: { x: 0.1234567890123, y: -0.987654321 } },
      { vertex: vertexAt(mesh, 40, 0), target: { x: 47.31, y: 5.5 } },
      { vertex: vertexAt(mesh, 20, 30), target: { x: 19.9, y: 35.1 } },
    ];
    const result = solveArap(mesh, pins);
    for (const pin of pins) {
      expect(result.positions[pin.vertex].x).toBe(pin.target.x);
      expect(result.positions[pin.vertex].y).toBe(pin.target.y);
    }
  });

  it('is energy non-increasing across iterations and improves a genuine deformation', () => {
    const pins: PuppetPin[] = [
      { vertex: vertexAt(mesh, 0, 0), target: { x: 0, y: 0 } },
      { vertex: vertexAt(mesh, 0, 30), target: { x: 0, y: 30 } },
      { vertex: vertexAt(mesh, 40, 0), target: { x: 36, y: 14 } },
      { vertex: vertexAt(mesh, 40, 30), target: { x: 33, y: 38 } },
    ];
    const result = solveArap(mesh, pins, { maxIterations: 60, tolerance: 0 });
    const history = result.energyHistory;
    expect(history.length).toBe(result.iterations + 1);
    expect(history[0]).toBeGreaterThan(0);
    for (let k = 1; k < history.length; k += 1) {
      expect(history[k]).toBeLessThanOrEqual(history[k - 1] * (1 + 1e-12) + 1e-14);
    }
    expect(history[history.length - 1]).toBeLessThan(history[0]);
    expect(result.energy).toBe(history[history.length - 1]);
    expect(result.energy).toBeCloseTo(arapEnergy(mesh, result.positions), 8);
  });

  it('is energy non-increasing from an arbitrary (non-rigid) warm start too', () => {
    const initialPositions = mesh.vertices.map((v, i) => ({
      x: v.x + 4 * Math.sin(i * 1.7),
      y: v.y + 4 * Math.cos(i * 2.3),
    }));
    const pins: PuppetPin[] = [
      { vertex: vertexAt(mesh, 0, 0), target: { x: 1, y: 2 } },
      { vertex: vertexAt(mesh, 40, 30), target: { x: 38, y: 33 } },
    ];
    const history = solveArap(mesh, pins, { initialPositions, tolerance: 0, maxIterations: 40 }).energyHistory;
    for (let k = 1; k < history.length; k += 1) {
      expect(history[k]).toBeLessThanOrEqual(history[k - 1] * (1 + 1e-12) + 1e-14);
    }
    expect(history[history.length - 1]).toBeLessThan(history[0]);
  });

  it('closed-form local rotation matches a brute-force angle search for the energy', () => {
    const positions = mesh.vertices.map((v, i) => ({
      x: v.x * 1.1 + 2 * Math.sin(i),
      y: v.y * 0.9 + 2 * Math.cos(1.3 * i),
    }));
    const neighbours = new Map<number, Map<number, number>>();
    const addWeight = (i: number, j: number, w: number) => {
      for (const [p, q] of [
        [i, j],
        [j, i],
      ]) {
        const row = neighbours.get(p) ?? new Map<number, number>();
        row.set(q, (row.get(q) ?? 0) + w);
        neighbours.set(p, row);
      }
    };
    for (const [ia, ib, ic] of mesh.triangles) {
      const [a, b, c] = [mesh.vertices[ia], mesh.vertices[ib], mesh.vertices[ic]];
      const area2 = Math.abs((b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x));
      const cot = (p: Point2, q: Point2, r: Point2) => ((q.x - p.x) * (r.x - p.x) + (q.y - p.y) * (r.y - p.y)) / area2;
      addWeight(ib, ic, 0.5 * cot(a, b, c));
      addWeight(ic, ia, 0.5 * cot(b, c, a));
      addWeight(ia, ib, 0.5 * cot(c, a, b));
    }
    let brute = 0;
    for (const [i, row] of neighbours) {
      let best = Infinity;
      const steps = 20000;
      for (let k = 0; k < steps; k += 1) {
        const theta = (2 * Math.PI * k) / steps;
        const cs = Math.cos(theta);
        const sn = Math.sin(theta);
        let e = 0;
        for (const [j, w] of row) {
          const ex = mesh.vertices[i].x - mesh.vertices[j].x;
          const ey = mesh.vertices[i].y - mesh.vertices[j].y;
          const dx = positions[i].x - positions[j].x - (cs * ex - sn * ey);
          const dy = positions[i].y - positions[j].y - (sn * ex + cs * ey);
          e += w * (dx * dx + dy * dy);
        }
        best = Math.min(best, e);
      }
      brute += best;
    }
    const exact = arapEnergy(mesh, positions);
    expect(exact).toBeLessThanOrEqual(brute + 1e-9);
    expect(Math.abs(exact - brute) / brute).toBeLessThan(1e-6);
  });

  it('matches the global-step optimality condition at the solution (stationarity)', () => {
    // At convergence, perturbing any free vertex must not lower the energy.
    const pins: PuppetPin[] = [
      { vertex: vertexAt(mesh, 0, 0), target: { x: 0, y: 0 } },
      { vertex: vertexAt(mesh, 40, 30), target: { x: 30, y: 38 } },
    ];
    const result = solveArap(mesh, pins, { maxIterations: 5000, tolerance: 1e-15 });
    const pinned = new Set(pins.map((p) => p.vertex));
    for (let v = 0; v < mesh.vertices.length; v += 1) {
      if (pinned.has(v)) {
        continue;
      }
      for (const [dx, dy] of [
        [1e-4, 0],
        [-1e-4, 0],
        [0, 1e-4],
        [0, -1e-4],
      ]) {
        const moved = result.positions.map((p, i) => (i === v ? { x: p.x + dx, y: p.y + dy } : p));
        expect(arapEnergy(mesh, moved)).toBeGreaterThanOrEqual(result.energy - 1e-9);
      }
    }
  });

  it('holds a component with no pin at rest and deforms the pinned component independently', () => {
    const islands = gridMesh(5, 1, { cell: 10, skip: (c) => c === 2 });
    const comps = meshComponents(islands);
    expect(comps.count).toBe(2);
    const left = comps.componentOfVertex[vertexAt(islands, 0, 0)];
    const pin: PuppetPin = { vertex: vertexAt(islands, 0, 0), target: { x: 5, y: 5 } };
    const result = solveArap(islands, [pin]);
    islands.vertices.forEach((v, i) => {
      if (comps.componentOfVertex[i] === left) {
        expect(result.positions[i].x).toBeCloseTo(v.x + 5, 10);
        expect(result.positions[i].y).toBeCloseTo(v.y + 5, 10);
      } else {
        expect(result.positions[i]).toEqual(v);
        expect(result.heldVertices).toContain(i);
      }
    });
  });

  it('treats one pin per component as a translation of each component', () => {
    const islands = gridMesh(5, 1, { cell: 10, skip: (c) => c === 2 });
    const pins: PuppetPin[] = [
      { vertex: vertexAt(islands, 0, 0), target: { x: -1, y: 2 } },
      { vertex: vertexAt(islands, 50, 10), target: { x: 53, y: 4 } },
    ];
    const result = solveArap(islands, pins);
    const comps = meshComponents(islands);
    islands.vertices.forEach((v, i) => {
      const [dx, dy] = comps.componentOfVertex[i] === comps.componentOfVertex[pins[0].vertex] ? [-1, 2] : [3, -6];
      expect(result.positions[i].x).toBeCloseTo(v.x + dx, 10);
      expect(result.positions[i].y).toBeCloseTo(v.y + dy, 10);
    });
    expect(result.heldVertices).toEqual([]);
  });

  it('works on a mesh with a hole and keeps a rigid pin motion exact', () => {
    const holey = gridMesh(4, 4, { cell: 5, skip: (c, r) => c === 1 && r === 1 });
    const pins = [vertexAt(holey, 0, 0), vertexAt(holey, 20, 0), vertexAt(holey, 20, 20)].map((vertex) => ({
      vertex,
      target: rotateAbout(holey.vertices[vertex], { x: 3, y: 3 }, 1.2, { x: 1, y: -2 }),
    }));
    const result = solveArap(holey, pins);
    const expected = holey.vertices.map((v) => rotateAbout(v, { x: 3, y: 3 }, 1.2, { x: 1, y: -2 }));
    expect(maxDistance(result.positions, expected)).toBeLessThan(1e-10);
  });

  it('solves when every vertex is pinned (no free variables)', () => {
    const tiny = gridMesh(1, 1);
    const pins = tiny.vertices.map((v, vertex) => ({ vertex, target: { x: v.x * 2, y: v.y * 2 } }));
    const result = solveArap(tiny, pins);
    expect(result.positions).toEqual(pins.map((p) => p.target));
    expect(result.iterations).toBe(0);
    expect(result.converged).toBe(true);
  });

  it('detects fold-over and reports it without repairing it', () => {
    const quad = gridMesh(1, 1); // triangles [0,1,3] and [0,3,2] with the (0,0)-(1,1) diagonal
    const vertex = (x: number, y: number) => vertexAt(quad, x, y);
    // Pin all four corners so that the (1,1) corner is dragged across the diagonal.
    const pins: PuppetPin[] = [
      { vertex: vertex(0, 0), target: { x: 0, y: 0 } },
      { vertex: vertex(1, 0), target: { x: 1, y: 0 } },
      { vertex: vertex(0, 1), target: { x: 0, y: 1 } },
      { vertex: vertex(1, 1), target: { x: -0.5, y: -0.5 } },
    ];
    const result = solveArap(quad, pins);
    expect(result.foldedTriangles.length).toBeGreaterThan(0);
    for (const pin of pins) {
      expect(result.positions[pin.vertex]).toEqual(pin.target);
    }
    expect(findFoldedTriangles(quad, quad.vertices)).toEqual([]);
    const collapsed = quad.vertices.map(() => ({ x: 0, y: 0 }));
    expect(findFoldedTriangles(quad, collapsed)).toEqual([0, 1]);
  });

  it('is deterministic and does not mutate its inputs', () => {
    const pins: PuppetPin[] = [
      { vertex: vertexAt(mesh, 0, 0), target: { x: 1, y: 1 } },
      { vertex: vertexAt(mesh, 40, 0), target: { x: 35, y: 12 } },
      { vertex: vertexAt(mesh, 20, 30), target: { x: 22, y: 33 } },
    ];
    const meshBefore = JSON.stringify(mesh);
    const pinsBefore = JSON.stringify(pins);
    const first = solveArap(mesh, pins);
    const second = solveArap(mesh, pins);
    expect(second).toEqual(first);
    expect(JSON.stringify(mesh)).toBe(meshBefore);
    expect(JSON.stringify(pins)).toBe(pinsBefore);

    // Order of pins does not change the result.
    const reversed = solveArap(mesh, [...pins].reverse());
    expect(reversed.positions).toEqual(first.positions);
  });

  it('uses initialPositions for free vertices (the warm start), and overwrites pinned vertices', () => {
    const initialPositions = mesh.vertices.map((v, i) => ({ x: v.x + 3 * Math.sin(i), y: v.y + 3 * Math.cos(i) }));
    const pins: PuppetPin[] = [
      { vertex: vertexAt(mesh, 0, 0), target: { x: 1, y: 2 } },
      { vertex: vertexAt(mesh, 40, 30), target: { x: 38, y: 33 } },
    ];
    // Zero iterations: the answer is the warm start, with the pins forced onto their targets.
    const warm = solveArap(mesh, pins, { initialPositions, maxIterations: 0 });
    const pinned = new Set(pins.map((pin) => pin.vertex));
    mesh.vertices.forEach((_, i) => {
      const expected = pinned.has(i) ? pins.find((pin) => pin.vertex === i)!.target : initialPositions[i];
      expect(warm.positions[i]).toEqual(expected);
    });
    expect(warm.energyHistory[0]).toBe(arapEnergy(mesh, warm.positions));
    // The cold start is a different (rigid) guess, so the two differ.
    const cold = solveArap(mesh, pins, { maxIterations: 0 });
    expect(maxDistance(cold.positions, warm.positions)).toBeGreaterThan(1);
  });

  it('keeps held (pin-less component) vertices at rest even when initialPositions moves them', () => {
    const islands = gridMesh(5, 1, { cell: 10, skip: (c) => c === 2 });
    const comps = meshComponents(islands);
    const pin: PuppetPin = { vertex: vertexAt(islands, 0, 0), target: { x: 5, y: 5 } };
    const initialPositions = islands.vertices.map((v) => ({ x: v.x + 7, y: v.y - 9 }));
    const result = solveArap(islands, [pin], { initialPositions });
    const held = islands.vertices
      .map((_, i) => i)
      .filter((i) => comps.componentOfVertex[i] !== comps.componentOfVertex[pin.vertex]);
    expect(held.length).toBeGreaterThan(0);
    expect(result.heldVertices).toEqual(held);
    for (const i of held) expect(result.positions[i]).toEqual(islands.vertices[i]);
  });

  it('converges under the documented default maxIterations and tolerance', () => {
    // 10 x 10 cells (121 vertices), a 2-pin diagonal drag: the brief's measured case (about 22 iterations).
    const grid = gridMesh(10, 10, { cell: 10 });
    const pins: PuppetPin[] = [
      { vertex: 0, target: { x: 0, y: 0 } },
      { vertex: grid.vertices.length - 1, target: { x: 60, y: 100 } },
    ];
    const byDefault = solveArap(grid, pins);
    // Neither the default 100-iteration cap nor a loose tolerance (1e-3 stops after about 6 iterations).
    expect(byDefault.converged).toBe(true);
    expect(byDefault.iterations).toBeGreaterThan(10);
    expect(byDefault.iterations).toBeLessThan(100);
    // And the default stopping rule leaves the energy at the limit: the 1e-3 rule would stop 2e-4 above it.
    const limit = solveArap(grid, pins, { tolerance: 0, maxIterations: 3000 }).energy;
    expect((byDefault.energy - limit) / limit).toBeLessThan(1e-8);
  });

  it('honours maxIterations and reports non-convergence', () => {
    const pins: PuppetPin[] = [
      { vertex: vertexAt(mesh, 0, 0), target: { x: 0, y: 0 } },
      { vertex: vertexAt(mesh, 40, 30), target: { x: 20, y: 40 } },
    ];
    const capped = solveArap(mesh, pins, { maxIterations: 2, tolerance: 0 });
    expect(capped.iterations).toBe(2);
    expect(capped.converged).toBe(false);
    const none = solveArap(mesh, pins, { maxIterations: 0 });
    expect(none.iterations).toBe(0);
    expect(none.energyHistory).toHaveLength(1);
  });
});

describe('review fixes (9 Dec 2026)', () => {
  it('keeps a small ring valid far from the origin (area is taken relative to its first vertex)', () => {
    const far = 1e8;
    const ring = [
      { x: far, y: far },
      { x: far + 1, y: far },
      { x: far + 1, y: far + 1 },
      { x: far, y: far + 1 },
    ];
    expect(validateSilhouette({ regions: [{ outer: ring, holes: [] }] })).toEqual([]);
  });
});

describe('bounds and input refusal (PEWORK-1388)', () => {
  const quad = gridMesh(1, 1);
  const pin: PuppetPin = { vertex: 0, target: { x: 0, y: 0 } };
  const issuesOf = (run: () => unknown): string[] => {
    try {
      run();
    } catch (error) {
      expect(error).toBeInstanceOf(PuppetWarpValidationError);
      return codes((error as PuppetWarpValidationError).issues);
    }
    return [];
  };

  it('lets a caller lower the free-vertex, vertex and triangle limits, never raise them', () => {
    expect(issuesOf(() => solveArap(quad, [pin], { maxFreeVertices: 2 }))).toEqual(['invalid-option']);
    expect(issuesOf(() => solveArap(quad, [pin], { maxFreeVertices: 3 }))).toEqual([]);
    expect(issuesOf(() => solveArap(quad, [pin], { maxVertices: 3 }))).toEqual(['mesh-too-large']);
    expect(issuesOf(() => solveArap(quad, [pin], { maxTriangles: 1 }))).toEqual(['mesh-too-large']);
    for (const options of [
      { maxFreeVertices: MAX_FREE_VERTICES + 1 },
      { maxVertices: MAX_VERTICES + 1 },
      { maxTriangles: MAX_TRIANGLES + 1 },
      { maxFreeVertices: Number.NaN },
      { maxVertices: -1 },
      { maxTriangles: 1.5 },
    ]) {
      expect(issuesOf(() => solveArap(quad, [pin], options))).toEqual(['invalid-option']);
    }
  });

  it('refuses an oversize mesh or pin list without reading its elements', () => {
    // Holes only: reading any element would fail with a different error.
    const vertices = new Array<Point2>(MAX_VERTICES + 1);
    const triangles = new Array<Triangle>(MAX_TRIANGLES + 1);
    expect(codes(validateMesh({ vertices, triangles: quad.triangles }))).toEqual(['mesh-too-large']);
    expect(codes(validateMesh({ vertices: quad.vertices, triangles }))).toEqual(['mesh-too-large']);
    expect(issuesOf(() => solveArap({ vertices, triangles: quad.triangles }, [pin]))).toEqual(['mesh-too-large']);
    expect(issuesOf(() => solveArap(quad, new Array<PuppetPin>(MAX_VERTICES + 1)))).toEqual(['too-many-pins']);
  });

  it('bounds maxIterations', () => {
    expect(issuesOf(() => solveArap(quad, [pin], { maxIterations: MAX_ITERATIONS + 1 }))).toEqual(['invalid-option']);
    expect(issuesOf(() => solveArap(quad, [pin], { maxIterations: MAX_ITERATIONS }))).toEqual([]);
  });

  it('refuses a tolerance that would report convergence without converging', () => {
    for (const tolerance of [1, 5, -1, Number.NaN]) {
      expect(issuesOf(() => solveArap(quad, [pin], { tolerance }))).toEqual(['invalid-option']);
    }
  });

  it('refuses finite coordinates outside the supported range', () => {
    // Both cross-product terms overflow to Infinity, so the area is NaN and passed every area test.
    const huge: TriangleMesh = {
      vertices: [
        { x: 0, y: 0 },
        { x: 1e200, y: 1e200 },
        { x: 1e200, y: 2e200 },
      ],
      triangles: [[0, 1, 2]],
    };
    expect(codes(validateMesh(huge))).toEqual(['vertex-out-of-range', 'vertex-out-of-range']);
    const far = { x: MAX_COORDINATE * 2, y: 0 };
    expect(codes(validatePins(quad, [{ vertex: 0, target: far }]))).toEqual(['pin-target-out-of-range']);
    expect(codes(validatePins(quad, [{ vertex: 0, target: { x: 0, y: -MAX_COORDINATE } }]))).toEqual([]);
    const initialPositions = [...quad.vertices];
    initialPositions[3] = far;
    expect(issuesOf(() => solveArap(quad, [pin], { initialPositions }))).toEqual(['invalid-initial-positions']);
  });

  it('refuses sparse initialPositions and triangles without exactly three indices', () => {
    expect(issuesOf(() => solveArap(quad, [pin], { initialPositions: new Array<Point2>(4) }))).toEqual([
      'invalid-initial-positions',
    ]);
    for (const bad of [
      [0, 1],
      [0, 1, 3, 2],
    ]) {
      const mesh = { vertices: quad.vertices, triangles: [bad as unknown as Triangle, ...quad.triangles] };
      expect(codes(validateMesh(mesh))).toContain('triangle-index-out-of-range');
    }
  });

  it('refuses a negative or non-finite minRelativeArea, which let collinear triangles through', () => {
    const collinear: TriangleMesh = {
      vertices: [
        { x: 0, y: 0 },
        { x: 1, y: 0 },
        { x: 2, y: 0 },
      ],
      triangles: [[0, 1, 2]],
    };
    for (const minRelativeArea of [Number.NaN, -1, Infinity]) {
      expect(codes(validateMesh(collinear, { minRelativeArea }))).toContain('invalid-option');
    }
  });
});
