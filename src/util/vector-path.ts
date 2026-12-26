/**
 * Vector path model, cubic Bezier flattening, exact area-coverage rasterizer, mask feather
 * and path-to-selection conversion. Pure, dependency-free reference code: nothing here is
 * wired into tools, stores or rendering.
 *
 * Conventions
 * - Coordinates are document pixels; pixel (i, j) covers the square [i, i+1) x [j, j+1)
 *   and y grows downwards. The pixel centre is (i + 0.5, j + 0.5).
 * - Anchor handles are stored as offsets from their anchor, so moving an anchor moves its
 *   handles. A zero offset means "no handle".
 * - Open subpaths are filled as if closed by a straight segment (as Photoshop does).
 * - Coverage is the exact area of (pixel square intersect filled region), in [0, 1].
 */
import type { Pos, RasterSelectionMask } from '../contexts/general-types.ts';
import { encodeRasterSelectionMask, MAX_RASTER_SELECTION_PIXELS } from './selection-mask.ts';

// ---------------------------------------------------------------------------
// Path model
// ---------------------------------------------------------------------------

export type VectorPoint = { x: number; y: number };

/** An anchor with Bezier handles stored as offsets from the anchor position. */
export type VectorAnchor = {
  x: number;
  y: number;
  /** Offset of the incoming control point from the anchor. {0,0} means no handle. */
  handleIn: VectorPoint;
  /** Offset of the outgoing control point from the anchor. {0,0} means no handle. */
  handleOut: VectorPoint;
};

export type VectorSubpath = { closed: boolean; anchors: VectorAnchor[] };

export type FillRule = 'nonzero' | 'evenodd';

export const VECTOR_PATH_VERSION = 1;

export type VectorPath = {
  version: typeof VECTOR_PATH_VERSION;
  fillRule: FillRule;
  subpaths: VectorSubpath[];
};

/** Upper bounds that keep a deserialized path from driving unbounded work. */
export const MAX_VECTOR_PATH_SUBPATHS = 4_096;
export const MAX_VECTOR_PATH_ANCHORS = 100_000;

export function cornerAnchor(x: number, y: number): VectorAnchor {
  return { x, y, handleIn: { x: 0, y: 0 }, handleOut: { x: 0, y: 0 } };
}

/** Anchor with explicit handle offsets (relative to the anchor). */
export function curveAnchor(x: number, y: number, handleIn: VectorPoint, handleOut: VectorPoint): VectorAnchor {
  return { x, y, handleIn: { ...handleIn }, handleOut: { ...handleOut } };
}

function assertCoordinate(value: number, what: string): void {
  if (!Number.isFinite(value) || Math.abs(value) > MAX_VECTOR_COORDINATE) {
    throw new RangeError(`${what} must be a finite number within +-${MAX_VECTOR_COORDINATE}, got ${value}`);
  }
}

/**
 * Throws RangeError for non-finite anchors/handles, magnitudes beyond MAX_VECTOR_COORDINATE, and
 * the subpath and anchor counts that parseVectorPath rejects.
 */
export function createVectorPath(subpaths: VectorSubpath[] = [], fillRule: FillRule = 'nonzero'): VectorPath {
  if (subpaths.length > MAX_VECTOR_PATH_SUBPATHS) {
    throw new RangeError(`A path is limited to ${MAX_VECTOR_PATH_SUBPATHS.toLocaleString()} subpaths`);
  }
  let anchorBudget = MAX_VECTOR_PATH_ANCHORS;
  for (const subpath of subpaths) {
    anchorBudget -= subpath.anchors.length;
    if (anchorBudget < 0) {
      throw new RangeError(`A path is limited to ${MAX_VECTOR_PATH_ANCHORS.toLocaleString()} anchors`);
    }
    for (const anchor of subpath.anchors) {
      assertCoordinate(anchor.x, 'Anchor x');
      assertCoordinate(anchor.y, 'Anchor y');
      assertCoordinate(anchor.handleIn.x, 'Handle x');
      assertCoordinate(anchor.handleIn.y, 'Handle y');
      assertCoordinate(anchor.handleOut.x, 'Handle x');
      assertCoordinate(anchor.handleOut.y, 'Handle y');
    }
  }
  return { version: VECTOR_PATH_VERSION, fillRule, subpaths };
}

/** Closed polygon subpath of corner anchors. */
export function polygonSubpath(points: readonly VectorPoint[], closed = true): VectorSubpath {
  return { closed, anchors: points.map((p) => cornerAnchor(p.x, p.y)) };
}

export function serializeVectorPath(path: VectorPath): string {
  return JSON.stringify(path);
}

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= MAX_VECTOR_COORDINATE;

function parsePoint(value: unknown): VectorPoint | null {
  if (!value || typeof value !== 'object') return null;
  const { x, y } = value as Record<string, unknown>;
  return isFiniteNumber(x) && isFiniteNumber(y) ? { x, y } : null;
}

/**
 * Validate a parsed JSON value and return a normalized copy (unknown keys dropped), or null
 * when the shape, version, fill rule, a coordinate or a size limit is invalid.
 */
export function parseVectorPath(value: unknown): VectorPath | null {
  if (!value || typeof value !== 'object') return null;
  const { version, fillRule, subpaths } = value as Record<string, unknown>;
  if (version !== VECTOR_PATH_VERSION) return null;
  if (fillRule !== 'nonzero' && fillRule !== 'evenodd') return null;
  if (!Array.isArray(subpaths) || subpaths.length > MAX_VECTOR_PATH_SUBPATHS) return null;

  let anchorBudget = MAX_VECTOR_PATH_ANCHORS;
  const parsedSubpaths: VectorSubpath[] = [];
  for (const rawSubpath of subpaths as unknown[]) {
    if (!rawSubpath || typeof rawSubpath !== 'object') return null;
    const { closed, anchors } = rawSubpath as Record<string, unknown>;
    if (typeof closed !== 'boolean' || !Array.isArray(anchors)) return null;
    anchorBudget -= anchors.length;
    if (anchorBudget < 0) return null;
    const parsedAnchors: VectorAnchor[] = [];
    for (const rawAnchor of anchors as unknown[]) {
      if (!rawAnchor || typeof rawAnchor !== 'object') return null;
      const record = rawAnchor as Record<string, unknown>;
      const handleIn = parsePoint(record.handleIn);
      const handleOut = parsePoint(record.handleOut);
      if (!handleIn || !handleOut || !isFiniteNumber(record.x) || !isFiniteNumber(record.y)) return null;
      parsedAnchors.push({ x: record.x, y: record.y, handleIn, handleOut });
    }
    parsedSubpaths.push({ closed, anchors: parsedAnchors });
  }
  return { version: VECTOR_PATH_VERSION, fillRule, subpaths: parsedSubpaths };
}

/** JSON string -> validated path, or null for malformed JSON or an invalid path. */
export function deserializeVectorPath(json: string): VectorPath | null {
  try {
    return parseVectorPath(JSON.parse(json) as unknown);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Flattening
// ---------------------------------------------------------------------------

export const DEFAULT_FLATTEN_TOLERANCE = 0.05;
/** Hard cap on segments per cubic; above it the stated tolerance is no longer guaranteed. */
export const MAX_SEGMENTS_PER_CURVE = 4_096;
/**
 * Most polyline vertices one path (or one raw polygon set) may produce over all its subpaths:
 * 1,048,576. It is derived from the coverage window budget: one vertex per 16 pixels keeps
 * a flattened path in the same memory range as the largest coverage window (about 93 MB measured
 * in Node, against 64 MiB). Every straight path that parses fits about ten times over.
 */
export const MAX_FLATTENED_VERTICES = MAX_RASTER_SELECTION_PIXELS / 16;

export type FlattenedSubpath = {
  /** Polyline vertices. For closed subpaths the closing vertex is not repeated. */
  points: VectorPoint[];
  closed: boolean;
};

function normalizeTolerance(tolerance: number | undefined): number {
  return typeof tolerance === 'number' && Number.isFinite(tolerance) && tolerance > 0
    ? tolerance
    : DEFAULT_FLATTEN_TOLERANCE;
}

/**
 * Number of uniform-parameter segments needed so the polyline stays within `tolerance` of the
 * cubic. For B(t) the second derivative is 6((1-t)D0 + tD1) with D0 = P0-2P1+P2 and
 * D1 = P1-2P2+P3, so |B''| <= 6M with M = max(|D0|, |D1|). Linear interpolation of a curve over
 * a parameter step h deviates by at most h^2/8 * max|B''| = 3M/(4n^2) for n segments, hence
 * n >= sqrt(3M / (4 tolerance)). The bound is on the distance between B(t) and the chord point
 * at the same t, so it holds in both directions (curve to polyline and polyline to curve).
 */
export function cubicSegmentCount(
  p0: VectorPoint,
  p1: VectorPoint,
  p2: VectorPoint,
  p3: VectorPoint,
  tolerance: number
): number {
  const d0 = Math.hypot(p0.x - 2 * p1.x + p2.x, p0.y - 2 * p1.y + p2.y);
  const d1 = Math.hypot(p1.x - 2 * p2.x + p3.x, p1.y - 2 * p2.y + p3.y);
  const m = Math.max(d0, d1);
  if (!(m > 0)) return 1;
  const n = Math.ceil(Math.sqrt((3 * m) / (4 * tolerance)));
  return Math.min(MAX_SEGMENTS_PER_CURVE, Math.max(1, n));
}

export function evaluateCubic(p0: VectorPoint, p1: VectorPoint, p2: VectorPoint, p3: VectorPoint, t: number) {
  const u = 1 - t;
  const a = u * u * u;
  const b = 3 * u * u * t;
  const c = 3 * u * t * t;
  const d = t * t * t;
  return { x: a * p0.x + b * p1.x + c * p2.x + d * p3.x, y: a * p0.y + b * p1.y + c * p2.y + d * p3.y };
}

type CubicControls = [VectorPoint, VectorPoint, VectorPoint, VectorPoint];

/** Control points of the segment from `a` to `b`, or null when both facing handles are zero (a straight line). */
function segmentControls(a: VectorAnchor, b: VectorAnchor): CubicControls | null {
  if (a.handleOut.x === 0 && a.handleOut.y === 0 && b.handleIn.x === 0 && b.handleIn.y === 0) return null;
  return [
    { x: a.x, y: a.y },
    { x: a.x + a.handleOut.x, y: a.y + a.handleOut.y },
    { x: b.x + b.handleIn.x, y: b.y + b.handleIn.y },
    { x: b.x, y: b.y },
  ];
}

/** A lower `maxVertices` tightens the limit; nothing raises it, and NaN refuses everything. */
function assertVertexCount(count: number, maxVertices: number): void {
  const limit = Math.min(maxVertices, MAX_FLATTENED_VERTICES);
  if (!(count <= limit)) {
    throw new RangeError(
      `A path is limited to ${limit.toLocaleString()} flattened vertices; simplify it or use a larger tolerance`
    );
  }
}

/**
 * Number of vertices flattenVectorPath emits for `path`, computed without producing any. Throws
 * RangeError at the first segment that takes the total over the limit, so the scan is bounded too.
 */
export function countFlattenedVertices(
  path: VectorPath,
  tolerance?: number,
  maxVertices: number = MAX_FLATTENED_VERTICES
): number {
  const tol = normalizeTolerance(tolerance);
  let total = 0;
  for (const { anchors, closed } of path.subpaths) {
    if (anchors.length === 0) continue;
    // A closed subpath omits the closing vertex, so its first vertex is not an extra one.
    if (!closed) total += 1;
    assertVertexCount(total, maxVertices);
    const segmentCount = closed ? anchors.length : anchors.length - 1;
    for (let index = 0; index < segmentCount; index += 1) {
      const controls = segmentControls(anchors[index]!, anchors[(index + 1) % anchors.length]!);
      total += controls ? cubicSegmentCount(...controls, tol) : 1;
      assertVertexCount(total, maxVertices);
    }
  }
  return total;
}

function flattenSubpath(subpath: VectorSubpath, tolerance: number): FlattenedSubpath {
  const { anchors, closed } = subpath;
  const points: VectorPoint[] = [];
  if (anchors.length === 0) return { points, closed };
  points.push({ x: anchors[0]!.x, y: anchors[0]!.y });
  const segmentCount = closed ? anchors.length : anchors.length - 1;
  for (let index = 0; index < segmentCount; index += 1) {
    const b = anchors[(index + 1) % anchors.length]!;
    const controls = segmentControls(anchors[index]!, b);
    if (controls) {
      const n = cubicSegmentCount(...controls, tolerance);
      for (let step = 1; step < n; step += 1) points.push(evaluateCubic(...controls, step / n));
    }
    const isLastClosingSegment = closed && index === anchors.length - 1;
    if (!isLastClosingSegment) points.push({ x: b.x, y: b.y });
  }
  return { points, closed };
}

/**
 * Flatten every subpath to a polyline within `tolerance` (pixels) of the true curve. Throws
 * RangeError before producing any point when the whole path needs more than `maxVertices`
 * vertices (at most MAX_FLATTENED_VERTICES); the tolerance is never loosened to make it fit.
 */
export function flattenVectorPath(path: VectorPath, tolerance?: number, maxVertices?: number): FlattenedSubpath[] {
  countFlattenedVertices(path, tolerance, maxVertices);
  const tol = normalizeTolerance(tolerance);
  return path.subpaths.map((subpath) => flattenSubpath(subpath, tol));
}

/**
 * Integer pixel bounds enclosing the flattened path, or null when it has no finite points.
 * Throws RangeError over the vertex limit, as flattenVectorPath does.
 */
export function vectorPathPixelBounds(path: VectorPath, tolerance?: number, maxVertices?: number): Pos | null {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const { points } of flattenVectorPath(path, tolerance, maxVertices)) {
    for (const p of points) {
      if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
      minX = Math.min(minX, p.x);
      minY = Math.min(minY, p.y);
      maxX = Math.max(maxX, p.x);
      maxY = Math.max(maxY, p.y);
    }
  }
  if (minX > maxX) return null;
  const x = Math.floor(minX);
  const y = Math.floor(minY);
  return { x, y, width: Math.ceil(maxX) - x, height: Math.ceil(maxY) - y };
}

// ---------------------------------------------------------------------------
// Coverage rasterizer
// ---------------------------------------------------------------------------

/** One coverage window is bounded to this many pixels; larger areas must be rendered in tiles. */
export const MAX_COVERAGE_PIXELS = MAX_RASTER_SELECTION_PIXELS;

/** forEachCoverageTile refuses bounds that would need more tiles than this (e.g. 60 MP at 64 px is ~15k). */
export const MAX_COVERAGE_TILES = 65_536;

/** Integer pixel rectangle. */
export type PixelRect = { x: number; y: number; width: number; height: number };

/** Row-major coverage in [0, 1] for the pixel window starting at document pixel (x, y). */
export type CoverageMask = PixelRect & { data: Float32Array };

/**
 * 'exact' (default): per pixel row the edges are split into slabs (at edge ends and at every
 * pairwise crossing) in which edges do not cross, the fill rule is resolved on each slab, and
 * the exact trapezoid area is accumulated. Exact for any fill rule and any self-overlap.
 *
 * 'accumulation': font-rasterizer style signed-area accumulation. Accumulates the integral of
 * the winding number W over each pixel and maps it with min(1,|A|) (nonzero) or a triangle
 * wave (evenodd). Cheaper, and identical to 'exact' whenever every pixel's winding number is 0
 * or 1 over the part of the pixel it touches; it over- or under-estimates in pixels where
 * edges cross, overlap or wind in opposite directions inside the same pixel.
 */
export type CoverageMethod = 'exact' | 'accumulation';

export type RasterizeOptions = {
  tolerance?: number;
  method?: CoverageMethod;
  /** Lowers MAX_FLATTENED_VERTICES for this call. */
  maxVertices?: number;
};

/** Values within this distance of 0 or 1 are snapped, removing accumulation round-off. */
const SNAP = 1e-9;
const SLAB_EPS = 1e-12;

/** Largest coordinate magnitude (px) accepted by the rasterizer; beyond it slopes can overflow. */
export const MAX_VECTOR_COORDINATE = 1e9;

/**
 * 'exact' cost bound. Resolving one pixel row costs about (slabs x edges crossing the row),
 * and every pairwise crossing adds a slab, so the cost is roughly cubic for pathological
 * self-intersecting input. A row is rejected when it has more than MAX_EXACT_ROW_EDGES edges,
 * or when crossings x edges exceeds MAX_EXACT_ROW_WORK (about 100 ms per row worst case at the limit). Both are far above ordinary artwork.
 */
export const MAX_EXACT_ROW_EDGES = 4_096;
export const MAX_EXACT_ROW_WORK = 600_000;

function validateRect(rect: PixelRect): void {
  const { x, y, width, height } = rect;
  if (
    !Number.isSafeInteger(x) ||
    !Number.isSafeInteger(y) ||
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width < 0 ||
    height < 0
  ) {
    throw new RangeError('Coverage bounds must be integer pixel rectangles with non-negative size');
  }
  if (width * height > MAX_COVERAGE_PIXELS) {
    throw new RangeError(`A coverage window is limited to ${MAX_COVERAGE_PIXELS.toLocaleString()} pixels; use tiles`);
  }
}

/**
 * Add the area to the RIGHT of a segment to the row accumulator. `lo..hi` is the x range the
 * segment sweeps while moving through `dy` (0 < dy <= 1) of the row, `s` the signed weight.
 * After a prefix sum over the row, acc[c] holds sum of s * area-right-of-segment inside
 * column c. Parts left of the window fill every column; parts right of it contribute nothing.
 */
function addRight(acc: Float64Array, width: number, s: number, lo: number, hi: number, dy: number): void {
  if (lo > hi) [lo, hi] = [hi, lo];
  if (lo >= width) return;
  if (hi <= 0) {
    acc[0]! += s * dy;
    return;
  }
  if (lo < 0 || hi > width) {
    const span = hi - lo;
    if (lo < 0) acc[0]! += (s * dy * -lo) / span;
    const clippedLo = Math.max(lo, 0);
    const clippedHi = Math.min(hi, width);
    addRightClipped(acc, s, clippedLo, clippedHi, (dy * (clippedHi - clippedLo)) / span);
    return;
  }
  addRightClipped(acc, s, lo, hi, dy);
}

function addRightClipped(acc: Float64Array, s: number, lo: number, hi: number, dy: number): void {
  const d = s * dy;
  const span = hi - lo;
  if (span < 1e-9) {
    const x = (lo + hi) / 2;
    const column = Math.floor(x);
    const inside = d * (1 - (x - column));
    acc[column]! += inside;
    acc[column + 1]! += d - inside;
    return;
  }
  const first = Math.floor(lo);
  const last = Math.ceil(hi) - 1;
  let previous = 0;
  for (let column = first; column <= last; column += 1) {
    // Mean of clamp(column + 1 - x, 0, 1) for x uniformly distributed over [lo, hi].
    const below = Math.max(0, Math.min(hi, column) - lo);
    const from = Math.max(lo, column);
    const to = Math.min(hi, column + 1);
    const inColumn = to > from ? (to - from) * (column + 1 - (from + to) / 2) : 0;
    const value = (d * (below + inColumn)) / span;
    acc[column]! += value - previous;
    previous = value;
  }
  acc[last + 1]! += d - previous;
}

type Scratch = {
  ya: Float64Array;
  yb: Float64Array;
  xa: Float64Array;
  slope: Float64Array;
  xMin: Float64Array;
  xMax: Float64Array;
  weight: Int8Array;
  order: number[];
};

function createScratch(capacity: number): Scratch {
  return {
    ya: new Float64Array(capacity),
    yb: new Float64Array(capacity),
    xa: new Float64Array(capacity),
    slope: new Float64Array(capacity),
    xMin: new Float64Array(capacity),
    xMax: new Float64Array(capacity),
    weight: new Int8Array(capacity),
    order: [],
  };
}

function isInside(rule: FillRule, winding: number): boolean {
  return rule === 'nonzero' ? winding !== 0 : Math.abs(winding) % 2 === 1;
}

/**
 * Resolve the fill rule exactly on one pixel row (row-local y in [0, 1]) and accumulate it. The
 * caller has checked `count` against MAX_EXACT_ROW_EDGES, which also bounds the pair scan and the
 * slabs made by edge ends; MAX_EXACT_ROW_WORK bounds the slabs added by crossings.
 */
function accumulateRowExact(acc: Float64Array, width: number, rule: FillRule, count: number, seg: Scratch): void {
  const { ya, yb, xa, slope, xMin, xMax, weight } = seg;
  const xAt = (i: number, y: number) => xa[i]! + slope[i]! * (y - ya[i]!);

  const breaks: number[] = [0, 1];
  for (let i = 0; i < count; i += 1) breaks.push(ya[i]!, yb[i]!);
  let crossings = 0;
  for (let i = 0; i < count; i += 1) {
    for (let j = i + 1; j < count; j += 1) {
      if (xMax[i]! < xMin[j]! || xMax[j]! < xMin[i]!) continue;
      const dm = slope[i]! - slope[j]!;
      if (dm === 0) continue;
      const y = (xa[j]! - slope[j]! * ya[j]! - xa[i]! + slope[i]! * ya[i]!) / dm;
      if (!(y > Math.max(ya[i]!, ya[j]!) && y < Math.min(yb[i]!, yb[j]!))) continue;
      crossings += 1;
      if (crossings * count > MAX_EXACT_ROW_WORK) {
        throw new RangeError(
          `Exact coverage found at least ${crossings} edge crossings among ${count} edges in one pixel row (limit ${MAX_EXACT_ROW_WORK.toLocaleString()} crossing-edge steps); ` +
            `use method: 'accumulation' or simplify the path`
        );
      }
      breaks.push(y);
    }
  }
  breaks.sort((a, b) => a - b);

  const order = seg.order;
  for (let slab = 0; slab + 1 < breaks.length; slab += 1) {
    const y0 = breaks[slab]!;
    const y1 = breaks[slab + 1]!;
    const dy = y1 - y0;
    if (dy < SLAB_EPS) continue;
    const mid = (y0 + y1) / 2;
    order.length = 0;
    for (let i = 0; i < count; i += 1) if (ya[i]! <= mid && yb[i]! >= mid) order.push(i);
    if (order.length === 0) continue;
    order.sort((a, b) => xAt(a, mid) - xAt(b, mid) || a - b);

    let winding = 0;
    let inside = false;
    for (const i of order) {
      winding += weight[i]!;
      const nowInside = isInside(rule, winding);
      if (nowInside === inside) continue;
      addRight(acc, width, nowInside ? 1 : -1, xAt(i, y0), xAt(i, y1), dy);
      inside = nowInside;
    }
  }
}

/**
 * Rasterize flattened polygons (implicitly closed) into exact area coverage over `bounds`.
 * Pure function of its inputs: no randomness, a fixed edge order, no input mutation.
 * Throws RangeError for non-finite points or |coordinate| > MAX_VECTOR_COORDINATE (no edge is
 * silently dropped), for more than `maxVertices` points in total (at most MAX_FLATTENED_VERTICES),
 * and for method 'exact' when a row exceeds MAX_EXACT_ROW_EDGES / _WORK. An empty window returns an
 * empty mask without reading the polygons.
 */
export function rasterizePolygons(
  polygons: ReadonlyArray<ReadonlyArray<VectorPoint>>,
  fillRule: FillRule,
  bounds: PixelRect,
  method: CoverageMethod = 'exact',
  maxVertices: number = MAX_FLATTENED_VERTICES
): CoverageMask {
  validateRect(bounds);
  const { x: originX, y: originY, width, height } = bounds;
  if (width > 0 && height > 0) {
    let vertices = 0;
    for (const polygon of polygons) {
      vertices += polygon.length;
      assertVertexCount(vertices, maxVertices);
    }
  }
  const data = new Float32Array(width * height);
  const result: CoverageMask = { x: originX, y: originY, width, height, data };
  if (width === 0 || height === 0) return result;

  // Edge list, normalized so that top < bottom, translated to window-local coordinates.
  const xTop: number[] = [];
  const yTop: number[] = [];
  const xBottom: number[] = [];
  const yBottom: number[] = [];
  const edgeWeight: number[] = [];
  for (const polygon of polygons) {
    const n = polygon.length;
    for (let i = 0; i < n; i += 1) {
      const a = polygon[i]!;
      const b = polygon[(i + 1) % n]!;
      const ax = a.x - originX;
      const ay = a.y - originY;
      const bx = b.x - originX;
      const by = b.y - originY;
      assertCoordinate(a.x, 'Polygon point x');
      assertCoordinate(a.y, 'Polygon point y');
      if (ay === by) continue;
      const down = by > ay;
      const top = down ? { x: ax, y: ay } : { x: bx, y: by };
      const bottom = down ? { x: bx, y: by } : { x: ax, y: ay };
      if (bottom.y <= 0 || top.y >= height) continue;
      xTop.push(top.x);
      yTop.push(top.y);
      xBottom.push(bottom.x);
      yBottom.push(bottom.y);
      edgeWeight.push(down ? 1 : -1);
    }
  }
  const edgeCount = xTop.length;
  if (edgeCount === 0) return result;

  const sortedEdges = Array.from({ length: edgeCount }, (_, i) => i).sort((a, b) => yTop[a]! - yTop[b]! || a - b);
  const slopes = new Float64Array(edgeCount);
  for (let i = 0; i < edgeCount; i += 1) {
    const slope = (xBottom[i]! - xTop[i]!) / (yBottom[i]! - yTop[i]!);
    if (!Number.isFinite(slope)) throw new RangeError('Polygon edge is too close to horizontal and steep to rasterize');
    slopes[i] = slope;
  }

  const acc = new Float64Array(width + 2);
  let scratch = createScratch(16);
  let active: number[] = [];
  let nextEdge = 0;

  const firstRow = Math.max(0, Math.floor(yTop[sortedEdges[0]!]!));
  for (let row = firstRow; row < height; row += 1) {
    while (nextEdge < edgeCount && yTop[sortedEdges[nextEdge]!]! < row + 1) {
      active.push(sortedEdges[nextEdge]!);
      nextEdge += 1;
    }
    active = active.filter((edge) => yBottom[edge]! > row);
    if (active.length === 0) {
      if (nextEdge >= edgeCount) break;
      continue;
    }
    // Every active edge has a positive height inside this row, so this is the row's edge count.
    if (method === 'exact' && active.length > MAX_EXACT_ROW_EDGES) {
      throw new RangeError(
        `Exact coverage is limited to ${MAX_EXACT_ROW_EDGES} edges crossing one pixel row (found ${active.length}); ` +
          `use method: 'accumulation' or simplify the path`
      );
    }
    if (method === 'exact' && active.length > scratch.ya.length)
      scratch = createScratch(Math.max(active.length, scratch.ya.length * 2));

    let count = 0;
    for (const edge of active) {
      const top = yTop[edge]!;
      const bottom = yBottom[edge]!;
      const from = Math.max(top, row);
      const to = Math.min(bottom, row + 1);
      if (!(to > from)) continue;
      const x0 = from === top ? xTop[edge]! : xTop[edge]! + (from - top) * slopes[edge]!;
      const x1 = to === bottom ? xBottom[edge]! : xTop[edge]! + (to - top) * slopes[edge]!;
      if (method === 'accumulation') {
        addRight(acc, width, edgeWeight[edge]!, x0, x1, to - from);
        continue;
      }
      scratch.ya[count] = from - row;
      scratch.yb[count] = to - row;
      scratch.xa[count] = x0;
      scratch.slope[count] = slopes[edge]!;
      scratch.xMin[count] = Math.min(x0, x1);
      scratch.xMax[count] = Math.max(x0, x1);
      scratch.weight[count] = edgeWeight[edge]!;
      count += 1;
    }
    if (method === 'exact') accumulateRowExact(acc, width, fillRule, count, scratch);

    let running = 0;
    const base = row * width;
    for (let column = 0; column < width; column += 1) {
      running += acc[column]!;
      let value: number;
      if (method === 'exact') {
        value = running;
      } else if (fillRule === 'nonzero') {
        value = Math.abs(running);
      } else {
        const folded = Math.abs(running) % 2;
        value = folded > 1 ? 2 - folded : folded;
      }
      if (value < SNAP) value = 0;
      else if (value > 1 - SNAP) value = 1;
      data[base + column] = value;
    }
    acc.fill(0);
  }
  return result;
}

/**
 * Flatten `path` and rasterize its exact area coverage over `bounds`. The window is validated
 * first, and an empty window returns an empty mask without flattening the path.
 */
export function rasterizeVectorPath(path: VectorPath, bounds: PixelRect, options: RasterizeOptions = {}): CoverageMask {
  validateRect(bounds);
  const { method, tolerance, maxVertices } = options;
  const isEmpty = bounds.width === 0 || bounds.height === 0;
  const polygons = isEmpty ? [] : flattenVectorPath(path, tolerance, maxVertices).map((subpath) => subpath.points);
  return rasterizePolygons(polygons, path.fillRule, bounds, method, maxVertices);
}

/**
 * Rasterize `bounds` in square tiles of at most `tileSize` pixels, so peak coverage memory is
 * one tile (plus the flattened path) regardless of the document size. The path is flattened
 * once. Tiles are produced in row-major order. Each tile is exact on its own, so the union of
 * tiles equals one whole-window rasterization. An empty window produces no tiles and does not
 * flatten the path.
 *
 * Not atomic: the window, tile count and vertex limits are checked before the first `onTile`, but
 * an 'exact' row limit can refuse a later tile after earlier ones were delivered. Stage the tiles
 * and publish them only after this function returns. An exception from `onTile` stops the loop.
 */
export function forEachCoverageTile(
  path: VectorPath,
  bounds: PixelRect,
  tileSize: number,
  onTile: (tile: CoverageMask) => void,
  options: RasterizeOptions = {}
): void {
  if (!Number.isSafeInteger(tileSize) || tileSize <= 0 || tileSize * tileSize > MAX_COVERAGE_PIXELS) {
    throw new RangeError('tileSize must be a positive integer whose square fits the coverage budget');
  }
  const { x: bx, y: by, width: bw, height: bh } = bounds;
  if (
    !Number.isSafeInteger(bx) ||
    !Number.isSafeInteger(by) ||
    !Number.isSafeInteger(bw) ||
    !Number.isSafeInteger(bh) ||
    bw < 0 ||
    bh < 0 ||
    !Number.isSafeInteger(bx + bw) ||
    !Number.isSafeInteger(by + bh)
  ) {
    throw new RangeError('Coverage bounds must be integer pixel rectangles with non-negative size');
  }
  if (Math.ceil(bw / tileSize) * Math.ceil(bh / tileSize) > MAX_COVERAGE_TILES) {
    throw new RangeError(
      `Coverage bounds need more than ${MAX_COVERAGE_TILES.toLocaleString()} tiles; use a larger tileSize or smaller bounds`
    );
  }
  if (bw === 0 || bh === 0) return;
  const { method, tolerance, maxVertices } = options;
  const polygons = flattenVectorPath(path, tolerance, maxVertices).map((subpath) => subpath.points);
  for (let y = bounds.y; y < bounds.y + bounds.height; y += tileSize) {
    for (let x = bounds.x; x < bounds.x + bounds.width; x += tileSize) {
      const tile: PixelRect = {
        x,
        y,
        width: Math.min(tileSize, bounds.x + bounds.width - x),
        height: Math.min(tileSize, bounds.y + bounds.height - y),
      };
      onTile(rasterizePolygons(polygons, path.fillRule, tile, method, maxVertices));
    }
  }
}

/** Sum of coverage: the covered area in square pixels. */
export function coverageArea(mask: CoverageMask): number {
  let total = 0;
  for (let i = 0; i < mask.data.length; i += 1) total += mask.data[i]!;
  return total;
}

/** Quantize coverage to 8 bits (round half up). */
export function coverageToUint8(mask: CoverageMask): Uint8Array {
  const out = new Uint8Array(mask.data.length);
  for (let i = 0; i < out.length; i += 1) out[i] = Math.round(Math.min(1, Math.max(0, mask.data[i]!)) * 255);
  return out;
}

// ---------------------------------------------------------------------------
// Feather
// ---------------------------------------------------------------------------

/** Largest accepted feather radius in pixels. */
export const MAX_FEATHER_RADIUS = 512;
/**
 * Largest feather cost accepted, in multiply-adds (both passes), at about 1.25 ns each, so one
 * call stays near 5 s on the main thread. Measured: a 2048x2048 mask at radius 64 is 1.85e9 and
 * took 2.3 s; a 100x100 mask at radius 512 is 4.4e9 and is refused. Beyond the limit, clip the
 * window, work in tiles, or use a smaller radius.
 */
export const MAX_FEATHER_WORK = 4e9;
/** The Gaussian kernel is truncated (and renormalized to sum 1) at this many sigmas. */
export const FEATHER_KERNEL_SIGMAS = 3;

/**
 * Feather radius semantics: `radius` is the distance in pixels from the original edge at which
 * the soft edge has reached about 2 sigma, i.e. sigma = radius / 2. Across a straight edge the
 * coverage is Phi(-d / sigma): 0.5 on the edge and about 0.977 / 0.023 at +-radius. This is a
 * documented convention of this module; it is not claimed to match Photoshop's Feather numbers.
 */
export function featherRadiusToSigma(radius: number): number {
  return radius / 2;
}

function gaussianKernel(sigma: number): Float64Array {
  const half = Math.max(1, Math.ceil(FEATHER_KERNEL_SIGMAS * sigma));
  const kernel = new Float64Array(2 * half + 1);
  let sum = 0;
  for (let i = -half; i <= half; i += 1) {
    const value = Math.exp(-(i * i) / (2 * sigma * sigma));
    kernel[i + half] = value;
    sum += value;
  }
  for (let i = 0; i < kernel.length; i += 1) kernel[i]! /= sum;
  return kernel;
}

/**
 * Separable truncated-Gaussian feather of a coverage mask. Pixels outside the input window are
 * zero, and the output window is the input grown by the kernel half-width on each side, so the
 * total coverage (sum of the mask) is preserved up to float rounding. Pass `clip` (for example
 * the document rectangle) to compute only that window; coverage that falls outside it is then
 * lost, which is the only case where the total changes.
 */
export function featherCoverage(mask: CoverageMask, radius: number, options: { clip?: PixelRect } = {}): CoverageMask {
  if (!Number.isFinite(radius) || radius < 0 || radius > MAX_FEATHER_RADIUS) {
    throw new RangeError(`Feather radius must be between 0 and ${MAX_FEATHER_RADIUS}`);
  }
  if (radius === 0) {
    if (options.clip) {
      return cropCoverage(mask, options.clip);
    }
    return { ...mask, data: mask.data.slice() };
  }
  const kernel = gaussianKernel(featherRadiusToSigma(radius));
  const half = (kernel.length - 1) / 2;

  let window: PixelRect = {
    x: mask.x - half,
    y: mask.y - half,
    width: mask.width + 2 * half,
    height: mask.height + 2 * half,
  };
  if (options.clip) {
    validateRect(options.clip);
    const x0 = Math.max(window.x, options.clip.x);
    const y0 = Math.max(window.y, options.clip.y);
    const x1 = Math.min(window.x + window.width, options.clip.x + options.clip.width);
    const y1 = Math.min(window.y + window.height, options.clip.y + options.clip.height);
    window = { x: x0, y: y0, width: Math.max(0, x1 - x0), height: Math.max(0, y1 - y0) };
  }
  validateRect(window);
  const taps = kernel.length;
  const work = (mask.height * window.width + window.width * window.height) * taps;
  if (!(work <= MAX_FEATHER_WORK)) {
    throw new RangeError(
      `Feather of this mask at radius ${radius} costs about ${work.toExponential(2)} operations (limit ${MAX_FEATHER_WORK.toExponential(0)}); clip the window, work in tiles, or use a smaller radius`
    );
  }
  const out: CoverageMask = { ...window, data: new Float32Array(window.width * window.height) };
  if (window.width === 0 || window.height === 0 || mask.width === 0 || mask.height === 0) return out;

  // Horizontal pass: every source row, only the output columns.
  const horizontal = new Float32Array(mask.height * window.width);
  for (let row = 0; row < mask.height; row += 1) {
    const source = row * mask.width;
    for (let column = 0; column < window.width; column += 1) {
      const centre = window.x + column - mask.x; // source column under the kernel centre
      const from = Math.max(0, centre - half);
      const to = Math.min(mask.width - 1, centre + half);
      let sum = 0;
      for (let s = from; s <= to; s += 1) sum += mask.data[source + s]! * kernel[s - centre + half]!;
      horizontal[row * window.width + column] = sum;
    }
  }
  // Vertical pass.
  for (let row = 0; row < window.height; row += 1) {
    const centre = window.y + row - mask.y;
    const from = Math.max(0, centre - half);
    const to = Math.min(mask.height - 1, centre + half);
    for (let column = 0; column < window.width; column += 1) {
      let sum = 0;
      for (let s = from; s <= to; s += 1) sum += horizontal[s * window.width + column]! * kernel[s - centre + half]!;
      out.data[row * window.width + column] = Math.min(1, Math.max(0, sum));
    }
  }
  return out;
}

/** Copy the part of `mask` inside `rect`; pixels of `rect` outside the mask window are zero. */
export function cropCoverage(mask: CoverageMask, rect: PixelRect): CoverageMask {
  validateRect(rect);
  const out: CoverageMask = { ...rect, data: new Float32Array(rect.width * rect.height) };
  for (let row = 0; row < rect.height; row += 1) {
    const sourceRow = rect.y + row - mask.y;
    if (sourceRow < 0 || sourceRow >= mask.height) continue;
    for (let column = 0; column < rect.width; column += 1) {
      const sourceColumn = rect.x + column - mask.x;
      if (sourceColumn < 0 || sourceColumn >= mask.width) continue;
      out.data[row * rect.width + column] = mask.data[sourceRow * mask.width + sourceColumn]!;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Selection conversion
// ---------------------------------------------------------------------------

export type PathSelection = {
  /** The repo's packed one-bit mask, cropped to `bounds`. It carries no origin of its own. */
  mask: RasterSelectionMask;
  /** Where the cropped mask sits, in the same coordinate space as the coverage window. */
  bounds: Pos;
};

/**
 * Convert coverage to the repo's one-bit selection mask: a pixel is selected when its coverage
 * is at least `threshold` (default 0.5, i.e. at least half of the pixel is inside the path).
 * Returns null when no pixel qualifies (the selection-mask format cannot represent an empty
 * selection).
 *
 * Soft-edge loss: RasterSelectionMask is binary, so every fractional value, including all
 * anti-aliasing and any feather, collapses to 0 or 1 and cannot be recovered. A partially
 * covered pixel with coverage c lands 1 - c off when selected and c off when not, so the
 * selected area differs from the true area by at most the count of partially covered pixels
 * times max(threshold, 1 - threshold): 0.5 at the default threshold, up to almost 1 for a
 * threshold near 0 or 1. In practice the signed error mostly cancels. Keep the path (or the
 * CoverageMask) as the source of truth, and re-derive the selection after edits; soft
 * selections need the fractional soft-mask asset (PH-19).
 *
 * The coverage window must already be clipped to the document so the returned bounds are
 * valid selection bounds.
 */
export function coverageToSelectionMask(mask: CoverageMask, threshold = 0.5): PathSelection | null {
  if (!(threshold > 0 && threshold <= 1)) throw new RangeError('threshold must be in (0, 1]');
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let row = 0; row < mask.height; row += 1) {
    for (let column = 0; column < mask.width; column += 1) {
      if (mask.data[row * mask.width + column]! < threshold) continue;
      if (column < minX) minX = column;
      if (column > maxX) maxX = column;
      if (row < minY) minY = row;
      if (row > maxY) maxY = row;
    }
  }
  if (minX > maxX) return null;
  const width = maxX - minX + 1;
  const height = maxY - minY + 1;
  if (width * height > MAX_RASTER_SELECTION_PIXELS) {
    throw new RangeError(`Selection is limited to ${MAX_RASTER_SELECTION_PIXELS.toLocaleString()} pixels`);
  }
  const bits = new Uint8Array(width * height);
  for (let row = 0; row < height; row += 1) {
    for (let column = 0; column < width; column += 1) {
      if (mask.data[(minY + row) * mask.width + minX + column]! >= threshold) bits[row * width + column] = 1;
    }
  }
  const encoded = encodeRasterSelectionMask(bits, width, height, { x: 0, y: 0, width, height });
  if (!encoded) return null;
  return { mask: encoded, bounds: { x: mask.x + minX, y: mask.y + minY, width, height } };
}

/**
 * Expand a path selection back to a binary (0 or 1) coverage window.
 *
 * Decodes the packed bits directly (row-major, least significant bit first) rather than through
 * the shared selection-mask validator, because that validator currently rejects some correctly
 * encoded masks (see docs/VECTOR-PATH-RASTER.md). Returns null for malformed Base64 or a payload
 * whose length does not match the dimensions.
 */
export function selectionMaskToCoverage(selection: PathSelection): CoverageMask | null {
  const { x, y } = selection.bounds;
  const { width, height, data: encoded } = selection.mask;
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) return null;
  if (width * height > MAX_RASTER_SELECTION_PIXELS) return null;
  let binary: string;
  try {
    binary = atob(encoded);
  } catch {
    return null;
  }
  if (binary.length !== Math.ceil((width * height) / 8)) return null;
  const data = new Float32Array(width * height);
  for (let index = 0; index < data.length; index += 1) {
    if ((binary.charCodeAt(index >>> 3) >> (index & 7)) & 1) data[index] = 1;
  }
  return { x, y, width, height, data };
}
