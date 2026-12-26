import { describe, expect, it } from 'vitest';
import { isCanonicalRasterSelectionMask } from '../selection-mask.ts';
import {
  type CoverageMask,
  type FillRule,
  type PixelRect,
  type VectorAnchor,
  type VectorPath,
  type VectorPoint,
  MAX_EXACT_ROW_EDGES,
  MAX_FEATHER_RADIUS,
  MAX_FEATHER_WORK,
  MAX_FLATTENED_VERTICES,
  MAX_SEGMENTS_PER_CURVE,
  MAX_VECTOR_COORDINATE,
  MAX_VECTOR_PATH_ANCHORS,
  MAX_VECTOR_PATH_SUBPATHS,
  coverageArea,
  coverageToSelectionMask,
  coverageToUint8,
  createVectorPath,
  cornerAnchor,
  countFlattenedVertices,
  cropCoverage,
  cubicSegmentCount,
  curveAnchor,
  deserializeVectorPath,
  evaluateCubic,
  featherCoverage,
  flattenVectorPath,
  forEachCoverageTile,
  parseVectorPath,
  polygonSubpath,
  rasterizePolygons,
  rasterizeVectorPath,
  selectionMaskToCoverage,
  serializeVectorPath,
  vectorPathPixelBounds,
} from '../vector-path.ts';

/** Deterministic PRNG (mulberry32) so failures reproduce. */
function prng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const rectPoints = (x0: number, y0: number, x1: number, y1: number): VectorPoint[] => [
  { x: x0, y: y0 },
  { x: x1, y: y0 },
  { x: x1, y: y1 },
  { x: x0, y: y1 },
];

const reversed = <T>(items: T[]): T[] => [...items].reverse();

const shoelace = (points: readonly VectorPoint[]) => {
  let sum = 0;
  for (let i = 0; i < points.length; i += 1) {
    const a = points[i]!;
    const b = points[(i + 1) % points.length]!;
    sum += a.x * b.y - b.x * a.y;
  }
  return Math.abs(sum) / 2;
};

const at = (mask: CoverageMask, x: number, y: number) => mask.data[(y - mask.y) * mask.width + (x - mask.x)]!;

const overlap = (a0: number, a1: number, b0: number, b1: number) => Math.max(0, Math.min(a1, b1) - Math.max(a0, b0));

/** Exact area of a convex polygon clipped to a pixel square (Sutherland-Hodgman). */
function convexPixelArea(polygon: VectorPoint[], px: number, py: number): number {
  let clipped = polygon;
  const clip = (inside: (p: VectorPoint) => boolean, cut: (a: VectorPoint, b: VectorPoint) => VectorPoint) => {
    const input = clipped;
    clipped = [];
    for (let i = 0; i < input.length; i += 1) {
      const a = input[i]!;
      const b = input[(i + 1) % input.length]!;
      if (inside(a)) {
        clipped.push(a);
        if (!inside(b)) clipped.push(cut(a, b));
      } else if (inside(b)) {
        clipped.push(cut(a, b));
      }
    }
  };
  const atX = (x: number) => (a: VectorPoint, b: VectorPoint) => ({
    x,
    y: a.y + ((b.y - a.y) * (x - a.x)) / (b.x - a.x),
  });
  const atY = (y: number) => (a: VectorPoint, b: VectorPoint) => ({
    x: a.x + ((b.x - a.x) * (y - a.y)) / (b.y - a.y),
    y,
  });
  clip((p) => p.x >= px, atX(px));
  if (clipped.length) clip((p) => p.x <= px + 1, atX(px + 1));
  if (clipped.length) clip((p) => p.y >= py, atY(py));
  if (clipped.length) clip((p) => p.y <= py + 1, atY(py + 1));
  return clipped.length >= 3 ? shoelace(clipped) : 0;
}

/** Brute-force supersampled coverage with an independent crossing-number winding calculation. */
function supersampledCoverage(polygons: VectorPoint[][], rule: FillRule, bounds: PixelRect, samples: number) {
  const out = new Float64Array(bounds.width * bounds.height);
  const winding = (x: number, y: number) => {
    let w = 0;
    for (const polygon of polygons) {
      for (let i = 0; i < polygon.length; i += 1) {
        const a = polygon[i]!;
        const b = polygon[(i + 1) % polygon.length]!;
        if (a.y <= y !== b.y <= y) {
          const crossX = a.x + ((y - a.y) / (b.y - a.y)) * (b.x - a.x);
          if (crossX < x) w += b.y > a.y ? 1 : -1;
        }
      }
    }
    return w;
  };
  for (let row = 0; row < bounds.height; row += 1) {
    for (let column = 0; column < bounds.width; column += 1) {
      let hits = 0;
      for (let sy = 0; sy < samples; sy += 1) {
        for (let sx = 0; sx < samples; sx += 1) {
          const w = winding(bounds.x + column + (sx + 0.5) / samples, bounds.y + row + (sy + 0.5) / samples);
          if (rule === 'nonzero' ? w !== 0 : Math.abs(w) % 2 === 1) hits += 1;
        }
      }
      out[row * bounds.width + column] = hits / (samples * samples);
    }
  }
  return out;
}

const WINDOW: PixelRect = { x: 0, y: 0, width: 24, height: 24 };

describe('path model and serialization', () => {
  const sample: VectorPath = createVectorPath(
    [
      {
        closed: true,
        anchors: [
          curveAnchor(1, 2, { x: -1, y: 0 }, { x: 1.5, y: 0.25 }),
          cornerAnchor(10, 2),
          curveAnchor(10, 9, { x: 0, y: -3 }, { x: 0, y: 3 }),
        ],
      },
      { closed: false, anchors: [cornerAnchor(0, 0), cornerAnchor(3, 3)] },
    ],
    'evenodd'
  );

  it('round-trips through JSON and keeps the version and fill rule', () => {
    const json = serializeVectorPath(sample);
    expect(deserializeVectorPath(json)).toEqual(sample);
    expect(JSON.parse(json)).toMatchObject({ version: 1, fillRule: 'evenodd' });
  });

  it('rejects unknown versions, fill rules, non-finite numbers, bad shapes and oversize paths', () => {
    const valid = JSON.parse(serializeVectorPath(sample)) as Record<string, unknown>;
    expect(parseVectorPath({ ...valid, version: 2 })).toBeNull();
    expect(parseVectorPath({ ...valid, fillRule: 'winding' })).toBeNull();
    expect(parseVectorPath({ ...valid, subpaths: 'nope' })).toBeNull();
    expect(parseVectorPath(null)).toBeNull();
    expect(deserializeVectorPath('{not json')).toBeNull();
    const nanPath = {
      version: 1,
      fillRule: 'nonzero',
      subpaths: [{ closed: true, anchors: [cornerAnchor(Number.NaN, 0)] }],
    };
    expect(parseVectorPath(JSON.parse(JSON.stringify(nanPath)) as unknown)).toBeNull();
    const infinite = { ...nanPath, subpaths: [{ closed: true, anchors: [cornerAnchor(Infinity, 0)] }] };
    expect(parseVectorPath(infinite)).toBeNull();
    const far = { ...nanPath, subpaths: [{ closed: true, anchors: [cornerAnchor(2 * MAX_VECTOR_COORDINATE, 0)] }] };
    expect(parseVectorPath(far)).toBeNull();
    const anchors = Array.from({ length: MAX_VECTOR_PATH_ANCHORS + 1 }, () => cornerAnchor(0, 0));
    const huge = { ...nanPath, subpaths: [{ closed: true, anchors }] };
    expect(parseVectorPath(huge)).toBeNull();
  });

  it('enforces the subpath count limit and requires a boolean closed flag', () => {
    const empty = { closed: true, anchors: [] };
    const base = { version: 1, fillRule: 'nonzero' };
    expect(
      parseVectorPath({ ...base, subpaths: Array.from({ length: MAX_VECTOR_PATH_SUBPATHS }, () => empty) })
    ).not.toBe(null);
    expect(
      parseVectorPath({ ...base, subpaths: Array.from({ length: MAX_VECTOR_PATH_SUBPATHS + 1 }, () => empty) })
    ).toBeNull();
    const anchors = [cornerAnchor(0, 0), cornerAnchor(4, 0), cornerAnchor(4, 4)];
    expect(parseVectorPath({ ...base, subpaths: [{ closed: false, anchors }] })).not.toBe(null);
    for (const closed of ['true', 1, 0, null, undefined]) {
      expect(parseVectorPath({ ...base, subpaths: [{ closed, anchors }] })).toBeNull();
    }
    expect(parseVectorPath({ ...base, subpaths: [{ anchors }] })).toBeNull();
  });

  it('drops unknown keys when parsing', () => {
    const noisy = { ...sample, extra: 1 } as unknown;
    expect(parseVectorPath(noisy)).toEqual(sample);
  });
});

describe('cubic Bezier flattening', () => {
  const curves: Array<[string, VectorPoint[]]> = [
    [
      'circle quadrant r=100',
      [
        { x: 100, y: 0 },
        { x: 100, y: 55.2285 },
        { x: 55.2285, y: 100 },
        { x: 0, y: 100 },
      ],
    ],
    [
      'S curve',
      [
        { x: 0, y: 0 },
        { x: 80, y: -60 },
        { x: -20, y: 90 },
        { x: 70, y: 30 },
      ],
    ],
    [
      'loop',
      [
        { x: 0, y: 0 },
        { x: 120, y: 80 },
        { x: -40, y: 80 },
        { x: 80, y: 0 },
      ],
    ],
    [
      // D0 = P0 - 2 P1 + P2 is zero and only D1 bends the curve: 31 segments are needed at 0.05.
      'straight start, late bend (D0 = 0)',
      [
        { x: 0, y: 0 },
        { x: 20, y: 0 },
        { x: 40, y: 0 },
        { x: 40, y: 60 },
      ],
    ],
    [
      'early bend, straight end (D1 = 0)',
      [
        { x: 40, y: 60 },
        { x: 40, y: 0 },
        { x: 20, y: 0 },
        { x: 0, y: 0 },
      ],
    ],
    [
      'cusp-like degenerate',
      [
        { x: 0, y: 0 },
        { x: 50, y: 50 },
        { x: 50, y: 50 },
        { x: 0, y: 0 },
      ],
    ],
  ];

  const distanceToPolyline = (p: VectorPoint, polyline: VectorPoint[]) => {
    let best = Infinity;
    for (let i = 0; i + 1 < polyline.length; i += 1) {
      const a = polyline[i]!;
      const b = polyline[i + 1]!;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const lengthSquared = dx * dx + dy * dy;
      const t =
        lengthSquared === 0 ? 0 : Math.min(1, Math.max(0, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lengthSquared));
      best = Math.min(best, Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy)));
    }
    return best;
  };

  it.each(curves)('%s stays within tolerance of the true curve', (_name, [p0, p1, p2, p3]) => {
    for (const tolerance of [0.5, 0.1, 0.01]) {
      const path = createVectorPath([
        {
          closed: false,
          anchors: [
            curveAnchor(p0!.x, p0!.y, { x: 0, y: 0 }, { x: p1!.x - p0!.x, y: p1!.y - p0!.y }),
            curveAnchor(p3!.x, p3!.y, { x: p2!.x - p3!.x, y: p2!.y - p3!.y }, { x: 0, y: 0 }),
          ],
        },
      ]);
      const [flat] = flattenVectorPath(path, tolerance);
      const polyline = flat!.points;
      expect(polyline[0]).toEqual({ x: p0!.x, y: p0!.y });
      expect(polyline[polyline.length - 1]).toEqual({ x: p3!.x, y: p3!.y });
      let worst = 0;
      for (let i = 0; i <= 4000; i += 1) {
        worst = Math.max(worst, distanceToPolyline(evaluateCubic(p0!, p1!, p2!, p3!, i / 4000), polyline));
      }
      expect(worst).toBeLessThanOrEqual(tolerance);
      const segments = cubicSegmentCount(p0!, p1!, p2!, p3!, tolerance);
      expect(polyline.length).toBe(segments + 1);
      polyline.forEach((vertex, i) => {
        // Vertices are exact samples of the curve at uniform parameter steps.
        const q = evaluateCubic(p0!, p1!, p2!, p3!, i / segments);
        expect(Math.hypot(vertex.x - q.x, vertex.y - q.y)).toBeLessThan(1e-9);
      });
    }
  });

  it('sizes the segment count from the larger of the two second differences, on both sides', () => {
    // |D0| = 0 and |D1| = 63.25 (and the mirror image): n = ceil(sqrt(3 * 63.25 / (4 * 0.05))) = 31.
    // Ignoring either difference would give 1 for one of the two curves, a single chord across a 60 px bend.
    const late = [
      { x: 0, y: 0 },
      { x: 20, y: 0 },
      { x: 40, y: 0 },
      { x: 40, y: 60 },
    ] as const;
    const early = [late[3], late[2], late[1], late[0]] as const;
    expect(cubicSegmentCount(late[0], late[1], late[2], late[3], 0.05)).toBe(31);
    expect(cubicSegmentCount(early[0], early[1], early[2], early[3], 0.05)).toBe(31);
  });

  it('caps the segments of one cubic at MAX_SEGMENTS_PER_CURVE', () => {
    const far = [
      { x: 0, y: 0 },
      { x: 1e6, y: 0 },
      { x: -1e6, y: 1e6 },
      { x: 5, y: 5 },
    ] as const;
    expect(cubicSegmentCount(far[0], far[1], far[2], far[3], 1e-6)).toBe(MAX_SEGMENTS_PER_CURVE);
    const path = createVectorPath([
      {
        closed: false,
        anchors: [
          curveAnchor(0, 0, { x: 0, y: 0 }, { x: 1e6, y: 0 }),
          curveAnchor(5, 5, { x: -1e6 - 5, y: 1e6 - 5 }, { x: 0, y: 0 }),
        ],
      },
    ]);
    expect(flattenVectorPath(path, 1e-6)[0]!.points).toHaveLength(MAX_SEGMENTS_PER_CURVE + 1);
  });

  it('treats a segment as straight only when both facing handles are zero', () => {
    // One handle alone bends the segment: each of the two must be honoured.
    for (const anchors of [
      [curveAnchor(0, 0, { x: 0, y: 0 }, { x: 0, y: 40 }), cornerAnchor(40, 0)], // handleOut only
      [cornerAnchor(0, 0), curveAnchor(40, 0, { x: 0, y: 40 }, { x: 0, y: 0 })], // handleIn only
    ]) {
      const [flat] = flattenVectorPath(createVectorPath([{ closed: false, anchors }]), 0.05);
      expect(flat!.points.length).toBeGreaterThan(2);
      expect(Math.max(...flat!.points.map((point) => point.y))).toBeGreaterThan(15);
    }
    const line = createVectorPath([{ closed: false, anchors: [cornerAnchor(0, 0), cornerAnchor(40, 0)] }]);
    expect(flattenVectorPath(line)[0]!.points).toEqual([
      { x: 0, y: 0 },
      { x: 40, y: 0 },
    ]);
  });

  it('uses more segments for tighter tolerance and exactly one for a straight cubic', () => {
    const [p0, p1, p2, p3] = curves[0]![1] as [VectorPoint, VectorPoint, VectorPoint, VectorPoint];
    expect(cubicSegmentCount(p0, p1, p2, p3, 0.01)).toBeGreaterThan(cubicSegmentCount(p0, p1, p2, p3, 1));
    const line = [
      { x: 0, y: 0 },
      { x: 1, y: 1 },
      { x: 2, y: 2 },
      { x: 3, y: 3 },
    ] as const;
    expect(cubicSegmentCount(line[0], line[1], line[2], line[3], 0.001)).toBe(1);
  });

  it('does not repeat the closing vertex of a closed subpath and treats bad tolerance as the default', () => {
    const path = createVectorPath([polygonSubpath(rectPoints(0, 0, 4, 3))]);
    expect(flattenVectorPath(path)[0]!.points).toEqual(rectPoints(0, 0, 4, 3));
    const curved = createVectorPath([
      {
        closed: true,
        anchors: [
          curveAnchor(0, 0, { x: 0, y: 0 }, { x: 10, y: 0 }),
          curveAnchor(10, 10, { x: 0, y: -10 }, { x: 0, y: 0 }),
          cornerAnchor(0, 10),
        ],
      },
    ]);
    expect(flattenVectorPath(curved, Number.NaN)).toEqual(flattenVectorPath(curved, 0.05));
    expect(flattenVectorPath(curved, -1)).toEqual(flattenVectorPath(curved, 0.05));
  });

  it('keeps the polygon area of a four-cubic circle close to the analytic circle area', () => {
    const r = 20.3;
    const k = 0.5522847498 * r;
    const cx = 30.4;
    const cy = 31.7;
    const anchors: VectorAnchor[] = [
      curveAnchor(cx + r, cy, { x: 0, y: -k }, { x: 0, y: k }),
      curveAnchor(cx, cy + r, { x: k, y: 0 }, { x: -k, y: 0 }),
      curveAnchor(cx - r, cy, { x: 0, y: k }, { x: 0, y: -k }),
      curveAnchor(cx, cy - r, { x: -k, y: 0 }, { x: k, y: 0 }),
    ];
    const path = createVectorPath([{ closed: true, anchors }]);
    const tolerance = 0.002;
    const [flat] = flattenVectorPath(path, tolerance);
    const exact = Math.PI * r * r;
    // The inscribed polygon is smaller by at most perimeter * tolerance; the kappa circle is
    // larger than the true circle by under 0.06%.
    expect(Math.abs(shoelace(flat!.points) - exact)).toBeLessThan(0.0006 * exact + 2 * Math.PI * r * tolerance);
    const mask = rasterizeVectorPath(path, { x: 0, y: 0, width: 64, height: 64 }, { tolerance });
    expect(coverageArea(mask)).toBeCloseTo(shoelace(flat!.points), 3);
  });
});

describe('analytic area-coverage rasterizer', () => {
  it('gives exact fractional coverage for an axis-aligned rectangle', () => {
    const polygon = rectPoints(2.25, 1.5, 5.75, 3);
    for (const method of ['exact', 'accumulation'] as const) {
      const mask = rasterizePolygons([polygon], 'nonzero', WINDOW, method);
      expect(at(mask, 2, 1)).toBe(0.375); // 0.75 x 0.5
      expect(at(mask, 3, 1)).toBe(0.5);
      expect(at(mask, 4, 1)).toBe(0.5);
      expect(at(mask, 5, 1)).toBe(0.375);
      expect(at(mask, 3, 2)).toBe(1);
      expect(at(mask, 2, 2)).toBe(0.75);
      expect(at(mask, 5, 2)).toBe(0.75);
      expect(at(mask, 1, 1)).toBe(0);
      expect(at(mask, 6, 2)).toBe(0);
      expect(at(mask, 3, 3)).toBe(0);
      expect(coverageArea(mask)).toBe(3.5 * 1.5);
    }
  });

  it('matches the analytic overlap product for many random fractional rectangles', () => {
    const random = prng(7);
    for (let trial = 0; trial < 40; trial += 1) {
      const x0 = random() * 10;
      const y0 = random() * 10;
      const x1 = x0 + random() * 12;
      const y1 = y0 + random() * 12;
      // Both windings must agree.
      for (const polygon of [rectPoints(x0, y0, x1, y1), reversed(rectPoints(x0, y0, x1, y1))]) {
        const mask = rasterizePolygons([polygon], 'nonzero', WINDOW);
        for (let y = 0; y < WINDOW.height; y += 1) {
          for (let x = 0; x < WINDOW.width; x += 1) {
            expect(at(mask, x, y)).toBeCloseTo(overlap(x, x + 1, x0, x1) * overlap(y, y + 1, y0, y1), 6);
          }
        }
      }
    }
  });

  it('gives a triangle the analytic area and matches an independent per-pixel clip', () => {
    const random = prng(11);
    for (let trial = 0; trial < 12; trial += 1) {
      const triangle = Array.from({ length: 3 }, () => ({ x: 1 + random() * 20, y: 1 + random() * 20 }));
      const mask = rasterizePolygons([triangle], 'nonzero', WINDOW);
      expect(coverageArea(mask)).toBeCloseTo(shoelace(triangle), 4);
      for (let y = 0; y < WINDOW.height; y += 1) {
        for (let x = 0; x < WINDOW.width; x += 1) {
          expect(Math.abs(at(mask, x, y) - convexPixelArea(triangle, x, y))).toBeLessThan(1e-6);
        }
      }
    }
  });

  it('handles a right triangle with a known area exactly', () => {
    const mask = rasterizePolygons(
      [
        [
          { x: 0, y: 0 },
          { x: 8, y: 0 },
          { x: 0, y: 8 },
        ],
      ],
      'nonzero',
      WINDOW
    );
    expect(coverageArea(mask)).toBeCloseTo(32, 5);
    expect(at(mask, 0, 0)).toBe(1);
    expect(at(mask, 3, 4)).toBeCloseTo(0.5, 6); // diagonal pixels are half covered
  });

  it('makes coverage sum to the polygon area for random simple polygons, and stays within [0, 1]', () => {
    const random = prng(23);
    for (let trial = 0; trial < 10; trial += 1) {
      const count = 5 + Math.floor(random() * 8);
      // Star-shaped around a centre, with sorted angles: simple, non-self-intersecting.
      const polygon = Array.from({ length: count }, (_, i) => {
        const angle = ((i + random() * 0.8) / count) * Math.PI * 2;
        const radius = 3 + random() * 8;
        return { x: 12 + Math.cos(angle) * radius, y: 12 + Math.sin(angle) * radius };
      });
      for (const rule of ['nonzero', 'evenodd'] as const) {
        const mask = rasterizePolygons([polygon], rule, WINDOW);
        expect(coverageArea(mask)).toBeCloseTo(shoelace(polygon), 4);
        for (const value of mask.data) {
          expect(value).toBeGreaterThanOrEqual(0);
          expect(value).toBeLessThanOrEqual(1);
        }
      }
    }
  });

  it('agrees with brute-force supersampling on random self-intersecting polygons for both fill rules', () => {
    const random = prng(99);
    for (let trial = 0; trial < 6; trial += 1) {
      const polygon = Array.from({ length: 7 }, () => ({ x: 2 + random() * 16, y: 2 + random() * 16 }));
      for (const rule of ['nonzero', 'evenodd'] as const) {
        const exact = rasterizePolygons([polygon], rule, WINDOW);
        const reference = supersampledCoverage([polygon], rule, WINDOW, 24);
        let worst = 0;
        let totalError = 0;
        for (let i = 0; i < reference.length; i += 1) {
          const error = Math.abs(exact.data[i]! - reference[i]!);
          worst = Math.max(worst, error);
          totalError += error;
        }
        expect(worst).toBeLessThan(0.06);
        expect(totalError / reference.length).toBeLessThan(0.003);
        expect(Math.abs(coverageArea(exact) - reference.reduce((a, b) => a + b, 0))).toBeLessThan(0.25);
      }
    }
  });

  it('is invariant to winding direction and to subpath order', () => {
    const a = [rectPoints(1.2, 1.2, 9.7, 8.4)];
    const b = [reversed(rectPoints(5.5, 4.5, 15.25, 12.75))];
    const forward = rasterizePolygons([...a, ...b], 'evenodd', WINDOW);
    const swapped = rasterizePolygons([...b, ...a], 'evenodd', WINDOW);
    expect(Array.from(swapped.data)).toEqual(Array.from(forward.data));
  });
});

describe('fill rules', () => {
  const squareA = rectPoints(0, 0, 6, 6);
  const squareB = rectPoints(3, 3, 9, 9);

  it('treats a same-direction self-overlap as filled under nonzero and as a hole under evenodd', () => {
    const nonzero = rasterizePolygons([squareA, squareB], 'nonzero', WINDOW);
    const evenodd = rasterizePolygons([squareA, squareB], 'evenodd', WINDOW);
    expect(coverageArea(nonzero)).toBeCloseTo(36 + 36 - 9, 5);
    expect(coverageArea(evenodd)).toBeCloseTo(36 + 36 - 18, 5);
    expect(at(nonzero, 4, 4)).toBe(1);
    expect(at(evenodd, 4, 4)).toBe(0);
    expect(at(evenodd, 1, 1)).toBe(1);
  });

  it('nonzero cancels opposite-direction overlap while the union differs from evenodd by fractional offsets', () => {
    const b = reversed(rectPoints(3.25, 3.5, 9.25, 9.5));
    const nonzero = rasterizePolygons([squareA, b], 'nonzero', WINDOW);
    const evenodd = rasterizePolygons([squareA, b], 'evenodd', WINDOW);
    const common = overlap(0, 6, 3.25, 9.25) * overlap(0, 6, 3.5, 9.5); // 2.75 * 2.5
    // Opposite windings: the overlap has winding 0 under nonzero, so it is a hole in both rules.
    expect(coverageArea(nonzero)).toBeCloseTo(36 + 36 - 2 * common, 5);
    expect(coverageArea(evenodd)).toBeCloseTo(36 + 36 - 2 * common, 5);
  });

  it('same-direction overlap with fractional offsets matches union (nonzero) and symmetric difference (evenodd)', () => {
    const b = rectPoints(3.25, 3.5, 9.25, 9.5);
    const common = overlap(0, 6, 3.25, 9.25) * overlap(0, 6, 3.5, 9.5);
    expect(coverageArea(rasterizePolygons([squareA, b], 'nonzero', WINDOW))).toBeCloseTo(72 - common, 5);
    expect(coverageArea(rasterizePolygons([squareA, b], 'evenodd', WINDOW))).toBeCloseTo(72 - 2 * common, 5);
  });

  it('cuts a hole for opposite-direction inner contours, and only evenodd for same-direction ones', () => {
    const outer = rectPoints(1, 1, 17, 17);
    const inner = rectPoints(5.5, 5.5, 12.25, 12.25);
    const holeArea = (12.25 - 5.5) ** 2;
    const outerArea = 16 * 16;
    expect(coverageArea(rasterizePolygons([outer, reversed(inner)], 'nonzero', WINDOW))).toBeCloseTo(
      outerArea - holeArea,
      5
    );
    expect(coverageArea(rasterizePolygons([outer, inner], 'nonzero', WINDOW))).toBeCloseTo(outerArea, 5);
    expect(coverageArea(rasterizePolygons([outer, inner], 'evenodd', WINDOW))).toBeCloseTo(outerArea - holeArea, 5);
    expect(coverageArea(rasterizePolygons([outer, reversed(inner)], 'evenodd', WINDOW))).toBeCloseTo(
      outerArea - holeArea,
      5
    );
  });

  it('pentagram: nonzero fills the centre, evenodd leaves a pentagonal hole', () => {
    const star = Array.from({ length: 5 }, (_, i) => {
      const angle = -Math.PI / 2 + (i * 4 * Math.PI) / 5;
      return { x: 12 + 10 * Math.cos(angle), y: 12 + 10 * Math.sin(angle) };
    });
    const nonzero = rasterizePolygons([star], 'nonzero', WINDOW);
    const evenodd = rasterizePolygons([star], 'evenodd', WINDOW);
    expect(at(nonzero, 12, 12)).toBe(1);
    expect(at(evenodd, 12, 12)).toBe(0);
    // The doubly wound centre is a regular pentagon with circumradius R * cos(2pi/5) / cos(pi/5).
    const innerRadius = (10 * Math.cos((2 * Math.PI) / 5)) / Math.cos(Math.PI / 5);
    const pentagonArea = (5 / 2) * innerRadius * innerRadius * Math.sin((2 * Math.PI) / 5);
    expect(coverageArea(nonzero) - coverageArea(evenodd)).toBeCloseTo(pentagonArea, 3);
    const reference = supersampledCoverage([star], 'evenodd', WINDOW, 24).reduce((a, b) => a + b, 0);
    expect(coverageArea(evenodd)).toBeCloseTo(reference, 0);
  });

  it('the accumulation method is exact for simple shapes but only approximate where edges overlap in one pixel', () => {
    const triangle = [
      { x: 2.3, y: 1.1 },
      { x: 19.7, y: 6.2 },
      { x: 7.9, y: 20.4 },
    ];
    const exact = rasterizePolygons([triangle], 'nonzero', WINDOW, 'exact');
    const fast = rasterizePolygons([triangle], 'nonzero', WINDOW, 'accumulation');
    for (let i = 0; i < exact.data.length; i += 1) expect(fast.data[i]!).toBeCloseTo(exact.data[i]!, 6);

    // Two identical same-direction rectangles that end inside a pixel: true coverage 0.5,
    // accumulated winding integral 1.0.
    const edge = rectPoints(0, 0, 2.5, 2);
    const trueFill = rasterizePolygons([edge, edge], 'nonzero', WINDOW, 'exact');
    const approx = rasterizePolygons([edge, edge], 'nonzero', WINDOW, 'accumulation');
    expect(at(trueFill, 2, 0)).toBe(0.5);
    expect(at(approx, 2, 0)).toBe(1);
  });
});

describe('accumulation method with the evenodd rule', () => {
  it('folds the winding integral with a triangle wave: 1.5 maps to 0.5, 2 maps to 0', () => {
    // A [0, 3] wide rectangle with a second same-direction rectangle ending at 1.5 inside pixel 1.
    // Pixel 0 has winding 2 everywhere (integral 2), pixel 1 has winding 2 on half and 1 on half
    // (integral 1.5), pixel 2 has winding 1. True evenodd coverage: 0, 0.5, 1.
    const wide = rectPoints(0, 0, 3, 2);
    const narrow = rectPoints(0, 0, 1.5, 2);
    for (const method of ['exact', 'accumulation'] as const) {
      const mask = rasterizePolygons([wide, narrow], 'evenodd', WINDOW, method);
      expect([at(mask, 0, 0), at(mask, 1, 0), at(mask, 2, 0)], method).toEqual([0, 0.5, 1]);
    }
    // Integral 2.25 folds back to 0.25 (triangle wave period 2), not to a clamped value.
    const third = rectPoints(0, 0, 1.25, 2);
    const mask = rasterizePolygons([wide, narrow, third], 'evenodd', WINDOW, 'accumulation');
    expect(at(mask, 1, 0)).toBeCloseTo(0.25, 6); // 1 + 0.5 + 0.25 = 1.75 folds to 0.25
    expect(at(mask, 0, 0)).toBe(1); // 3 folds to 1
  });
});

describe('clipping, windows and tiles', () => {
  const blob: VectorPath = createVectorPath([
    {
      closed: true,
      anchors: [
        curveAnchor(-30, 10, { x: 0, y: 25 }, { x: 0, y: -25 }),
        curveAnchor(40.5, -20.25, { x: -30, y: 0 }, { x: 30, y: 0 }),
        curveAnchor(95, 20.5, { x: 0, y: -25 }, { x: 0, y: 40 }),
        curveAnchor(30, 70, { x: 30, y: 0 }, { x: -30, y: 0 }),
      ],
    },
  ]);

  it('returns an all-zero mask for a path entirely outside the window', () => {
    const far = createVectorPath([polygonSubpath(rectPoints(100, 100, 120, 120))]);
    const mask = rasterizeVectorPath(far, WINDOW);
    expect(coverageArea(mask)).toBe(0);
    expect(mask.data.length).toBe(24 * 24);
  });

  it('clips to the window exactly: a rectangle larger than the window fills it, partly outside keeps fractions', () => {
    const big = rasterizePolygons([rectPoints(-1e6, -1e6, 1e6, 1e6)], 'nonzero', WINDOW);
    expect(coverageArea(big)).toBe(24 * 24);
    const edgeCase = rasterizePolygons([rectPoints(-5, -5, 3.5, 2.25)], 'nonzero', WINDOW);
    expect(coverageArea(edgeCase)).toBe(3.5 * 2.25);
    expect(at(edgeCase, 3, 0)).toBe(0.5);
    expect(at(edgeCase, 0, 2)).toBe(0.25);
  });

  it('a window equals the matching crop of a larger rasterization, including negative origins', () => {
    const wide: PixelRect = { x: -40, y: -30, width: 160, height: 120 };
    const sub: PixelRect = { x: -7, y: 3, width: 53, height: 41 };
    const whole = rasterizeVectorPath(blob, wide);
    const part = rasterizeVectorPath(blob, sub);
    expect(coverageArea(part)).toBeGreaterThan(0);
    const cropped = cropCoverage(whole, sub);
    for (let i = 0; i < part.data.length; i += 1) expect(part.data[i]!).toBeCloseTo(cropped.data[i]!, 6);
  });

  it('tile-wise rasterization reproduces the whole-window result and bounds the per-tile size', () => {
    const area: PixelRect = { x: -10, y: -10, width: 130, height: 95 };
    const whole = rasterizeVectorPath(blob, area);
    const stitched = new Float32Array(whole.data.length);
    let tiles = 0;
    forEachCoverageTile(blob, area, 32, (tile) => {
      tiles += 1;
      expect(tile.width * tile.height).toBeLessThanOrEqual(32 * 32);
      for (let row = 0; row < tile.height; row += 1) {
        for (let column = 0; column < tile.width; column += 1) {
          stitched[(tile.y - area.y + row) * area.width + (tile.x - area.x + column)] =
            tile.data[row * tile.width + column]!;
        }
      }
    });
    expect(tiles).toBe(Math.ceil(130 / 32) * Math.ceil(95 / 32));
    for (let i = 0; i < whole.data.length; i += 1) expect(stitched[i]!).toBeCloseTo(whole.data[i]!, 6);
  });

  it('forEachCoverageTile passes the rasterization method on to every tile', () => {
    // Two identical rectangles ending inside a pixel: exact coverage 0.5, accumulation 1.0.
    const edge = rectPoints(0, 0, 2.5, 2);
    const doubled = createVectorPath([polygonSubpath(edge), polygonSubpath(edge)]);
    const area: PixelRect = { x: 0, y: 0, width: 8, height: 4 };
    const firstTile = (options?: { method?: 'exact' | 'accumulation' }): CoverageMask => {
      let first: CoverageMask | undefined;
      forEachCoverageTile(
        doubled,
        area,
        4,
        (tile) => {
          first ??= tile;
        },
        options
      );
      return first!;
    };
    expect(at(firstTile(), 2, 0)).toBe(0.5); // the default stays exact
    expect(at(firstTile({ method: 'exact' }), 2, 0)).toBe(0.5);
    expect(at(firstTile({ method: 'accumulation' }), 2, 0)).toBe(1);
  });

  it('rejects windows that are not integer or exceed the per-window pixel budget', () => {
    expect(() => rasterizePolygons([], 'nonzero', { x: 0.5, y: 0, width: 4, height: 4 })).toThrow(RangeError);
    expect(() => rasterizePolygons([], 'nonzero', { x: 0, y: 0, width: 5000, height: 5000 })).toThrow(RangeError);
    expect(() => rasterizePolygons([], 'nonzero', { x: 0, y: 0, width: -1, height: 4 })).toThrow(RangeError);
    expect(rasterizePolygons([], 'nonzero', { x: 0, y: 0, width: 0, height: 4 }).data.length).toBe(0);
    expect(() => forEachCoverageTile(blob, WINDOW, 0, () => undefined)).toThrow(RangeError);
  });

  it('rejects non-finite and out-of-range coordinates instead of dropping edges', () => {
    const polygon = [...rectPoints(2, 2, 6, 6), { x: Number.NaN, y: 4 }];
    expect(() => rasterizePolygons([polygon], 'nonzero', WINDOW)).toThrow(RangeError);
    for (const method of ['exact', 'accumulation'] as const) {
      const huge = [
        { x: -1e308, y: -1e308 },
        { x: 1e308, y: -1e308 },
        { x: 0, y: 1e308 },
      ];
      expect(() => rasterizePolygons([huge], 'nonzero', WINDOW, method)).toThrow(RangeError);
    }
    expect(() => rasterizePolygons([rectPoints(0, 0, 2 * MAX_VECTOR_COORDINATE, 4)], 'nonzero', WINDOW)).toThrow(
      RangeError
    );
    // The limit itself is still accepted.
    expect(() =>
      rasterizePolygons([rectPoints(-MAX_VECTOR_COORDINATE, 0, MAX_VECTOR_COORDINATE, 4)], 'nonzero', WINDOW)
    ).not.toThrow();
  });

  it('rejects an edge whose slope overflows', () => {
    const sliver = [
      { x: 0, y: 0 },
      { x: 1e9, y: 1e-300 },
      { x: 0, y: 8 },
    ];
    expect(() => rasterizePolygons([sliver], 'nonzero', WINDOW)).toThrow(RangeError);
  });

  it('createVectorPath rejects non-finite or oversize anchors and handles', () => {
    expect(() => createVectorPath([{ closed: true, anchors: [cornerAnchor(Number.NaN, 0)] }])).toThrow(RangeError);
    expect(() => createVectorPath([{ closed: true, anchors: [cornerAnchor(1e308, 0)] }])).toThrow(RangeError);
    expect(() =>
      createVectorPath([{ closed: true, anchors: [curveAnchor(0, 0, { x: 0, y: 0 }, { x: Infinity, y: 0 })] }])
    ).toThrow(RangeError);
  });

  it('bounds the cost of exact coverage and leaves accumulation available', () => {
    // 2000 vertices alternating between two y values: every edge crosses every row of the window.
    let seed = 5;
    const rnd = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    const many = Array.from({ length: 2 * MAX_EXACT_ROW_EDGES }, (_, i) => ({ x: rnd() * 100, y: i % 2 ? 0.9 : 0.1 }));
    const start = performance.now();
    expect(() => rasterizePolygons([many], 'nonzero', { x: 0, y: 0, width: 100, height: 1 })).toThrow(/accumulation/);
    expect(performance.now() - start).toBeLessThan(10_000);
    expect(() =>
      rasterizePolygons([many], 'nonzero', { x: 0, y: 0, width: 100, height: 1 }, 'accumulation')
    ).not.toThrow();
  });

  it('rejects rows whose edge crossings make the slab work explode, but accepts ordinary dense paths', () => {
    let seed = 9;
    const rnd = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    const crossing = Array.from({ length: 160 }, (_, i) => ({ x: rnd() * 100, y: i % 2 ? 0.9 : 0.1 }));
    const row = { x: 0, y: 0, width: 100, height: 1 };
    expect(() => rasterizePolygons([crossing], 'nonzero', row)).toThrow(RangeError);
    // 20k-edge smooth ring: many edges overall, few per row.
    const ring = Array.from({ length: 20_000 }, (_, i) => {
      const a = (i / 20_000) * 2 * Math.PI;
      return { x: 300 + 250 * Math.cos(a), y: 300 + 250 * Math.sin(a) };
    });
    const mask = rasterizePolygons([ring], 'nonzero', { x: 0, y: 0, width: 600, height: 600 });
    expect(coverageArea(mask)).toBeGreaterThan(Math.PI * 249 * 249);
  });

  it('forEachCoverageTile validates bounds size and tile count', () => {
    const noop = () => undefined;
    for (const width of [Infinity, Number.NaN, -1, 1.5]) {
      expect(() => forEachCoverageTile(blob, { x: 0, y: 0, width, height: 4 }, 4, noop)).toThrow(RangeError);
    }
    expect(() => forEachCoverageTile(blob, { x: 0, y: 0, width: 4, height: Infinity }, 4, noop)).toThrow(RangeError);
    expect(() => forEachCoverageTile(blob, { x: 0, y: 0, width: 1e9, height: 1e9 }, 256, noop)).toThrow(RangeError);
    expect(() => forEachCoverageTile(blob, { x: Number.MAX_SAFE_INTEGER, y: 0, width: 4, height: 4 }, 4, noop)).toThrow(
      RangeError
    );
    let tiles = 0;
    forEachCoverageTile(blob, { x: 0, y: 0, width: 8, height: 8 }, 4, () => (tiles += 1));
    expect(tiles).toBe(4);
  });

  it('computes pixel bounds that enclose the flattened path', () => {
    const bounds = vectorPathPixelBounds(createVectorPath([polygonSubpath(rectPoints(2.25, 1.5, 5.75, 3))]));
    expect(bounds).toEqual({ x: 2, y: 1, width: 4, height: 2 });
    expect(vectorPathPixelBounds(createVectorPath())).toBeNull();
  });
});

describe('vector-mask feather', () => {
  const square = rasterizePolygons([rectPoints(10.25, 10.5, 30.75, 30)], 'nonzero', {
    x: 0,
    y: 0,
    width: 41,
    height: 41,
  });

  it('preserves total coverage when the output window is allowed to grow', () => {
    for (const radius of [1, 3.5, 8]) {
      const feathered = featherCoverage(square, radius);
      expect(feathered.width).toBeGreaterThan(square.width);
      expect(coverageArea(feathered)).toBeCloseTo(coverageArea(square), 3);
      for (const value of feathered.data) {
        expect(value).toBeGreaterThanOrEqual(0);
        expect(value).toBeLessThanOrEqual(1);
      }
    }
  });

  it('loses only the coverage that falls outside an explicit clip window', () => {
    const clip: PixelRect = { x: 15, y: 0, width: 30, height: 41 };
    const clipped = featherCoverage(square, 4, { clip });
    expect(clipped).toMatchObject(clip);
    const full = cropCoverage(featherCoverage(square, 4), clip);
    for (let i = 0; i < full.data.length; i += 1) expect(clipped.data[i]!).toBeCloseTo(full.data[i]!, 6);
    expect(coverageArea(clipped)).toBeLessThan(coverageArea(square));
  });

  it('uses sigma = radius / 2: 0.5 on a straight edge and about Phi(2) at +-radius', () => {
    const half = rasterizePolygons([rectPoints(-100, -100, 100, 0)], 'nonzero', {
      x: -60,
      y: -60,
      width: 120,
      height: 120,
    });
    const radius = 10;
    const feathered = featherCoverage(half, radius);
    // Along the edge y = 0: pixel row -1 covers [-1, 0) so its centre is 0.5 px inside.
    const column = 0;
    const inside = at(feathered, column, -1);
    const outside = at(feathered, column, 0);
    expect(inside + outside).toBeCloseTo(1, 4); // symmetric about the edge
    expect(inside).toBeGreaterThan(0.5);
    // Pixel centres sit radius + 0.5 px from the edge: Phi(10.5 / 5) = 0.9821 (kernel is discretized).
    expect(at(feathered, column, -1 - radius)).toBeCloseTo(0.982, 2);
    expect(at(feathered, column, radius)).toBeCloseTo(0.018, 2);
  });

  it('radius 0 with a clip window is the crop of the mask, and the clamp keeps output in [0, 1]', () => {
    const clip: PixelRect = { x: 12, y: 8, width: 20, height: 25 };
    const cropped = featherCoverage(square, 0, { clip });
    expect(cropped).toMatchObject(clip);
    const expected = cropCoverage(square, clip);
    expect(Array.from(cropped.data)).toEqual(Array.from(expected.data));
    expect(cropped.data).not.toBe(expected.data);
    // A mask that carries values above 1 is clamped back into the documented coverage range.
    const hot: CoverageMask = { x: 0, y: 0, width: 9, height: 9, data: new Float32Array(81).fill(1.5) };
    for (const value of featherCoverage(hot, 2).data) {
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThanOrEqual(1);
    }
    expect(at(featherCoverage(hot, 2), 4, 4)).toBe(1);
  });

  it('radius 0 is the identity, and invalid radii are rejected', () => {
    const same = featherCoverage(square, 0);
    expect(same).toMatchObject({ x: square.x, y: square.y, width: square.width, height: square.height });
    expect(Array.from(same.data)).toEqual(Array.from(square.data));
    expect(same.data).not.toBe(square.data);
    expect(() => featherCoverage(square, -1)).toThrow(RangeError);
    expect(() => featherCoverage(square, Number.NaN)).toThrow(RangeError);
    expect(() => featherCoverage(square, MAX_FEATHER_RADIUS + 1)).toThrow(RangeError);
  });
});

describe('path to selection conversion', () => {
  const disk = (cx: number, cy: number, r: number): VectorPath => {
    const k = 0.5522847498 * r;
    return createVectorPath([
      {
        closed: true,
        anchors: [
          curveAnchor(cx + r, cy, { x: 0, y: -k }, { x: 0, y: k }),
          curveAnchor(cx, cy + r, { x: k, y: 0 }, { x: -k, y: 0 }),
          curveAnchor(cx - r, cy, { x: 0, y: k }, { x: 0, y: -k }),
          curveAnchor(cx, cy - r, { x: -k, y: 0 }, { x: k, y: 0 }),
        ],
      },
    ]);
  };

  it('produces a canonical packed one-bit mask cropped to the selected bounds', () => {
    const coverage = rasterizePolygons([rectPoints(4, 5, 10, 9)], 'nonzero', WINDOW);
    const selection = coverageToSelectionMask(coverage);
    expect(selection).not.toBeNull();
    expect(selection!.bounds).toEqual({ x: 4, y: 5, width: 6, height: 4 });
    expect(selection!.mask).toMatchObject({ width: 6, height: 4 });
    expect(isCanonicalRasterSelectionMask(selection!.mask)).toBe(true);
    const back = selectionMaskToCoverage(selection!);
    expect(back).toMatchObject({ x: 4, y: 5, width: 6, height: 4 });
    expect(coverageArea(back!)).toBe(24);
  });

  it('collapses anti-aliasing to 0/1 at the threshold and cannot recover it (documented soft-edge loss)', () => {
    const coverage = rasterizePolygons([rectPoints(2.25, 1.5, 5.75, 3)], 'nonzero', WINDOW);
    const selection = coverageToSelectionMask(coverage)!;
    const back = selectionMaskToCoverage(selection)!;
    for (const value of back.data) expect([0, 1]).toContain(value);
    // Pixels at exactly 0.5 are selected; 0.375 is not.
    expect(at(back, 3, 1)).toBe(1);
    expect(at(back, 2, 1)).toBe(0);
    // Fractional values are gone, so the area is quantized away from the exact 5.25.
    expect(coverageArea(coverage)).toBe(5.25);
    expect(coverageArea(back)).not.toBe(5.25);
    // Threshold 1 keeps only fully covered pixels: columns 3-4 of row 2.
    expect(coverageArea(selectionMaskToCoverage(coverageToSelectionMask(coverage, 1)!)!)).toBe(2);
  });

  it('keeps the selected-pixel count within the partially-covered-pixel budget of the true area', () => {
    const random = prng(5);
    for (let trial = 0; trial < 8; trial += 1) {
      const cx = 20 + random();
      const cy = 20 + random();
      const r = 6 + random() * 8;
      const coverage = rasterizeVectorPath(disk(cx, cy, r), { x: 0, y: 0, width: 41, height: 41 });
      let partial = 0;
      for (const value of coverage.data) if (value > 0 && value < 1) partial += 1;
      const selected = coverageArea(selectionMaskToCoverage(coverageToSelectionMask(coverage)!)!);
      expect(Math.abs(selected - coverageArea(coverage))).toBeLessThanOrEqual(0.5 * partial);
      expect(Math.abs(selected - coverageArea(coverage))).toBeLessThan(0.05 * coverageArea(coverage));
    }
  });

  it('bounds the area error by max(threshold, 1 - threshold) per partially covered pixel, not by one half', () => {
    // A 19.8 x 19.8 square at offset 0.1: 76 partially covered edge pixels and true area 392.04.
    const coverage = rasterizePolygons([rectPoints(10.1, 10.1, 29.9, 29.9)], 'nonzero', {
      x: 0,
      y: 0,
      width: 41,
      height: 41,
    });
    let partial = 0;
    for (const value of coverage.data) if (value > 0 && value < 1) partial += 1;
    expect(partial).toBe(76);
    const trueArea = coverageArea(coverage);
    const errorAt = (threshold: number): number =>
      Math.abs(coverageArea(selectionMaskToCoverage(coverageToSelectionMask(coverage, threshold)!)!) - trueArea);
    for (const threshold of [0.1, 0.5, 0.95, 1]) {
      expect(errorAt(threshold)).toBeLessThanOrEqual(Math.max(threshold, 1 - threshold) * partial);
    }
    expect(errorAt(0.5)).toBeLessThanOrEqual(0.5 * partial);
    // The half-the-partial-pixels bound is specific to the default threshold.
    expect(errorAt(0.95)).toBeGreaterThan(0.5 * partial);
    expect(errorAt(1)).toBeGreaterThan(0.5 * partial);
  });

  it('selectionMaskToCoverage returns null for bad sizes, malformed Base64 and a payload of the wrong length', () => {
    const coverage = rasterizePolygons([rectPoints(4, 5, 10, 9)], 'nonzero', WINDOW);
    const selection = coverageToSelectionMask(coverage)!; // 6 x 4 = 24 bits = 3 bytes
    expect(selectionMaskToCoverage(selection)).not.toBeNull();
    const withData = (data: string) => ({ ...selection, mask: { ...selection.mask, data } });
    expect(selectionMaskToCoverage(withData('!!!not base64!!!'))).toBeNull();
    expect(selectionMaskToCoverage(withData(btoa('\u00ff\u00ff')))).toBeNull(); // 2 bytes, 3 expected
    expect(selectionMaskToCoverage(withData(btoa('\u00ff\u00ff\u00ff\u00ff')))).toBeNull(); // 4 bytes
    expect(selectionMaskToCoverage(withData(''))).toBeNull();
    expect(selectionMaskToCoverage({ ...selection, mask: { ...selection.mask, width: 0 } })).toBeNull();
    expect(selectionMaskToCoverage({ ...selection, mask: { ...selection.mask, height: 1.5 } })).toBeNull();
    expect(selectionMaskToCoverage({ ...selection, mask: { ...selection.mask, width: 1e9, height: 1e9 } })).toBeNull();
  });

  it('returns null for an empty selection and rejects bad thresholds', () => {
    const empty = rasterizePolygons([rectPoints(1, 1, 1.25, 1.25)], 'nonzero', WINDOW);
    expect(coverageToSelectionMask(empty)).toBeNull();
    expect(coverageToSelectionMask(rasterizePolygons([], 'nonzero', WINDOW))).toBeNull();
    expect(() => coverageToSelectionMask(empty, 0)).toThrow(RangeError);
    expect(() => coverageToSelectionMask(empty, 1.5)).toThrow(RangeError);
  });

  it('quantizes coverage to 8 bits', () => {
    const coverage = rasterizePolygons([rectPoints(0.5, 0, 2, 1)], 'nonzero', { x: 0, y: 0, width: 3, height: 1 });
    expect(Array.from(coverageToUint8(coverage))).toEqual([128, 255, 0]);
  });
});

describe('determinism and purity', () => {
  it('produces byte-identical results across runs and does not mutate the input', () => {
    const path = createVectorPath(
      [
        {
          closed: true,
          anchors: [
            curveAnchor(3, 3, { x: -4, y: 6 }, { x: 8, y: -2 }),
            curveAnchor(20, 5, { x: -6, y: -7 }, { x: 3, y: 9 }),
            curveAnchor(9, 21, { x: 9, y: 4 }, { x: -9, y: -4 }),
          ],
        },
        polygonSubpath(rectPoints(5, 5, 14.5, 13.25)),
      ],
      'evenodd'
    );
    const snapshot = JSON.stringify(path);
    const first = rasterizeVectorPath(path, WINDOW, { tolerance: 0.01 });
    const second = rasterizeVectorPath(path, WINDOW, { tolerance: 0.01 });
    expect(Buffer.from(first.data.buffer).equals(Buffer.from(second.data.buffer))).toBe(true);
    expect(JSON.stringify(path)).toBe(snapshot);
    const featherA = featherCoverage(first, 3);
    const featherB = featherCoverage(second, 3);
    expect(Buffer.from(featherA.data.buffer).equals(Buffer.from(featherB.data.buffer))).toBe(true);
    expect(Object.isFrozen(path)).toBe(false);
  });

  it('is unaffected by frozen inputs', () => {
    const frozen = Object.freeze(rectPoints(1, 1, 5, 5).map((p) => Object.freeze(p)));
    expect(() => rasterizePolygons([frozen], 'nonzero', WINDOW)).not.toThrow();
  });
});

describe('featherCoverage cost limit (review fix)', () => {
  it('refuses a feather whose cost exceeds MAX_FEATHER_WORK and accepts one under it', () => {
    const big: CoverageMask = { x: 0, y: 0, width: 1200, height: 1200, data: new Float32Array(1200 * 1200) };
    expect(() => featherCoverage(big, MAX_FEATHER_RADIUS)).toThrow(
      /clip the window, work in tiles, or use a smaller radius/
    );
    const small: CoverageMask = { x: 0, y: 0, width: 16, height: 16, data: new Float32Array(256).fill(1) };
    expect(() => featherCoverage(small, 4)).not.toThrow();
    expect(MAX_FEATHER_WORK).toBeGreaterThan(1e9);
  });
});

describe('aggregate flattening budget (PEWORK-1328)', () => {
  const NONE = { x: 0, y: 0 };
  const AREA: PixelRect = { x: 0, y: 0, width: 16, height: 16 };
  /** Closed two-cubic loop whose handles drive both curves to the per-curve cap: 8192 vertices. */
  const cappedLoop = {
    closed: true,
    anchors: [
      curveAnchor(0, 0, { x: -1e8, y: 1e8 }, { x: 1e8, y: -1e8 }),
      curveAnchor(8, 8, { x: -1e8, y: 1e8 }, { x: 1e8, y: -1e8 }),
    ],
  };
  const cappedLoops = (count: number) => createVectorPath(Array.from({ length: count }, () => cappedLoop));
  const mixed = createVectorPath([
    { closed: true, anchors: [] },
    { closed: false, anchors: [] },
    { closed: true, anchors: [cornerAnchor(3, 3)] },
    { closed: false, anchors: [cornerAnchor(3, 3)] },
    polygonSubpath(rectPoints(1, 1, 9, 9)),
    polygonSubpath(rectPoints(2, 2, 5, 5), false),
    { closed: true, anchors: [curveAnchor(4, 4, { x: 0, y: 9 }, { x: 9, y: 0 })] },
    { closed: true, anchors: [curveAnchor(2, 2, { x: 0, y: 7 }, NONE), curveAnchor(9, 9, NONE, { x: 5, y: 5 })] },
    { closed: false, anchors: [curveAnchor(1, 1, NONE, { x: 6, y: 0 }), curveAnchor(9, 4, { x: 0, y: -6 }, NONE)] },
  ]);
  const emitted = (path: VectorPath, tolerance?: number) =>
    flattenVectorPath(path, tolerance).reduce((sum, { points }) => sum + points.length, 0);

  it('refuses a path of individually capped curves whose total exceeds the budget', () => {
    const perLoop = 2 * MAX_SEGMENTS_PER_CURVE;
    const fitting = MAX_FLATTENED_VERTICES / perLoop;
    expect(countFlattenedVertices(cappedLoops(fitting))).toBe(MAX_FLATTENED_VERTICES);
    const over = cappedLoops(fitting + 1);
    const before = serializeVectorPath(over);
    expect(() => flattenVectorPath(over)).toThrow(/flattened vertices/);
    expect(() => vectorPathPixelBounds(over)).toThrow(/flattened vertices/);
    for (const method of ['exact', 'accumulation'] as const) {
      expect(() => rasterizeVectorPath(over, AREA, { method })).toThrow(/flattened vertices/);
      let tiles = 0;
      expect(() => forEachCoverageTile(over, AREA, 8, () => (tiles += 1), { method })).toThrow(/flattened vertices/);
      expect(tiles).toBe(0);
    }
    expect(serializeVectorPath(over)).toBe(before);
  });

  it('counts exactly the vertices that flattening emits, for every subpath shape and tolerance', () => {
    for (const tolerance of [undefined, 1, 0.05, 1e-4, Number.NaN]) {
      expect(countFlattenedVertices(mixed, tolerance)).toBe(emitted(mixed, tolerance));
      for (const subpath of mixed.subpaths) {
        const single = createVectorPath([subpath]);
        expect(countFlattenedVertices(single, tolerance)).toBe(emitted(single, tolerance));
      }
    }
    expect(countFlattenedVertices(cappedLoops(1), Number.MIN_VALUE)).toBe(2 * MAX_SEGMENTS_PER_CURVE);
  });

  it('succeeds at exactly the limit and refuses one below it, before reading further subpaths', () => {
    const total = countFlattenedVertices(mixed);
    expect(flattenVectorPath(mixed, undefined, total)).toEqual(flattenVectorPath(mixed));
    expect(() => flattenVectorPath(mixed, undefined, total - 1)).toThrow(RangeError);
    expect(vectorPathPixelBounds(mixed, undefined, total)).toEqual(vectorPathPixelBounds(mixed));
    expect(() => vectorPathPixelBounds(mixed, undefined, total - 1)).toThrow(RangeError);
    expect(rasterizeVectorPath(mixed, AREA, { maxVertices: total })).toEqual(rasterizeVectorPath(mixed, AREA));
    expect(() => rasterizeVectorPath(mixed, AREA, { maxVertices: total - 1 })).toThrow(RangeError);

    const unreadable = {
      closed: true,
      get anchors(): VectorAnchor[] {
        throw new Error('read past the refusal');
      },
    };
    const path: VectorPath = { ...mixed, subpaths: [polygonSubpath(rectPoints(0, 0, 1, 1)), unreadable] };
    expect(() => flattenVectorPath(path, undefined, 3)).toThrow(RangeError);
  });

  it('lets a caller lower the limit but never raise or disable it', () => {
    expect(() => flattenVectorPath(mixed, undefined, Number.NaN)).toThrow(RangeError);
    const over = cappedLoops(MAX_FLATTENED_VERTICES / (2 * MAX_SEGMENTS_PER_CURVE) + 1);
    expect(() => flattenVectorPath(over, undefined, Infinity)).toThrow(/flattened vertices/);
  });

  it('applies the same limit to raw polygons, in total rather than per polygon', () => {
    const square = rectPoints(1, 1, 5, 5);
    expect(rasterizePolygons([square, square], 'nonzero', AREA, 'exact', 8)).toEqual(
      rasterizePolygons([square, square], 'nonzero', AREA)
    );
    expect(() => rasterizePolygons([square, square], 'nonzero', AREA, 'exact', 7)).toThrow(/flattened vertices/);
    // A sparse array has the length without the storage.
    const sparse = new Array<VectorPoint>(MAX_FLATTENED_VERTICES + 1);
    expect(() => rasterizePolygons([sparse], 'nonzero', AREA)).toThrow(/flattened vertices/);
  });

  it('checks the window before flattening, and an empty window needs no flattening', () => {
    const over = cappedLoops(MAX_FLATTENED_VERTICES / (2 * MAX_SEGMENTS_PER_CURVE) + 1);
    expect(() => rasterizeVectorPath(over, { ...AREA, width: -1 })).toThrow(/Coverage bounds/);
    for (const empty of [
      { ...AREA, width: 0 },
      { ...AREA, height: 0 },
    ]) {
      expect(rasterizeVectorPath(over, empty)).toEqual({ ...empty, data: new Float32Array(0) });
      let tiles = 0;
      forEachCoverageTile(over, empty, 8, () => (tiles += 1));
      expect(tiles).toBe(0);
    }
  });

  it('createVectorPath enforces the same subpath and anchor counts as parseVectorPath', () => {
    const agree = (subpaths: VectorPath['subpaths'], accepted: boolean) => {
      const raw = { version: 1, fillRule: 'nonzero', subpaths };
      expect(parseVectorPath(raw) !== null).toBe(accepted);
      if (accepted) expect(() => createVectorPath(subpaths)).not.toThrow();
      else expect(() => createVectorPath(subpaths)).toThrow(RangeError);
    };
    const anchor = cornerAnchor(0, 0);
    const subpathOf = (count: number) => ({ closed: true, anchors: new Array<VectorAnchor>(count).fill(anchor) });
    agree(new Array(MAX_VECTOR_PATH_SUBPATHS).fill(subpathOf(1)), true);
    agree(new Array(MAX_VECTOR_PATH_SUBPATHS + 1).fill(subpathOf(1)), false);
    agree([subpathOf(MAX_VECTOR_PATH_ANCHORS - 1), subpathOf(1)], true);
    agree([subpathOf(MAX_VECTOR_PATH_ANCHORS), subpathOf(1)], false);
  });

  it('refuses a row at its first crossing over the work limit, without switching method', () => {
    // All lines cross pairwise, and a two-point polygon is two coincident edges: 42 lines give
    // 3,444 crossings x 84 edges = 289,296 steps (fits), 120 lines give 28,560 x 240 (does not).
    const fan = (edges: number) =>
      Array.from({ length: edges }, (_, i) => [
        { x: 1 + i / 100, y: 0.1 },
        { x: 9 - i / 90 - (i * i) / 1e5, y: 0.9 },
      ]);
    const row: PixelRect = { x: 0, y: 0, width: 16, height: 1 };
    expect(() => rasterizePolygons(fan(42), 'nonzero', row)).not.toThrow();
    expect(() => rasterizePolygons(fan(120), 'nonzero', row)).toThrow(
      // 2,501 x 240 is the first product over 600,000.
      /at least 2501 edge crossings.*accumulation/
    );
    expect(() => rasterizePolygons(fan(120), 'nonzero', row, 'accumulation')).not.toThrow();
  });

  it('stops at the tile whose callback throws', () => {
    let tiles = 0;
    expect(() =>
      forEachCoverageTile(mixed, AREA, 8, () => {
        tiles += 1;
        if (tiles === 2) throw new Error('cancelled');
      })
    ).toThrow('cancelled');
    expect(tiles).toBe(2);
  });
});
