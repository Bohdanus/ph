/**
 * Perspective Warp reference model (PEWORK-190, PH-33-S03). Prototype: dependency-free, not wired into any
 * tool, store or UI. Behaviour and open questions are in docs/PERSPECTIVE-WARP.md.
 *
 * Conventions:
 * - Coordinates are continuous pixel-edge coordinates: pixel (i, j) has its centre at (i + 0.5, j + 0.5), the
 *   same convention as `homography-resample.ts`.
 * - A quad is four corners in the order top-left, top-right, bottom-right, bottom-left of the plane as drawn
 *   (clockwise on screen). Edge i runs from corner i to corner (i + 1) % 4.
 * - A plane carries a source quad (where it sits on the image) and a destination quad (where it ends up). The
 *   homography of a plane maps source to destination; rendering walks the destination grid and samples the
 *   source through the inverse.
 * - Modes: `layout` edits source quads (destination is kept equal to source and rendering is the untouched
 *   image); `warp` freezes the source quads and edits destination corners.
 */

import type { Point } from '../contexts/general-types.ts';
import { applyHomography, invertHomography, isInvertibleHomography, type Homography } from './homography.ts';
import { throwIfAborted } from './fft2d.ts';
import { resampleThroughHomographyRowByRow } from './homography-resample.ts';
import { MAX_RASTER_FILTER_PIXELS } from './raster-filter-limit.ts';

export type Quad = readonly [Point, Point, Point, Point];

/** Corners that coincide within this distance (pixels) are one shared vertex. Snapping copies coordinates exactly. */
export const WELD_TOLERANCE = 1e-6;
/** Default width in pixels of the cross-fade over a shared edge. Every other edge anti-aliases over exactly 1 pixel. */
export const DEFAULT_BLEND_WIDTH = 2;
export const DEFAULT_MAX_CONDITION_NUMBER = 1e8;

const COLLINEAR_SINE = 1e-6;
const DUPLICATE_RELATIVE = 1e-9;
const NEAR_INTEGER = 1e-9;

/**
 * Render limits, refused with `RangeError` before anything is allocated. Judgement, not measurement, and a bound on the
 * inputs only: a render at the pixel limit still needs more than 1 GB.
 */
export const MAX_PERSPECTIVE_WARP_PIXELS = MAX_RASTER_FILTER_PIXELS;
export const MAX_PERSPECTIVE_WARP_PLANES = 64;
/** All plane tiles together: what bounds the work when planes are large or lie on top of each other. */
export const MAX_PERSPECTIVE_WARP_TILE_PIXELS = 4 * MAX_PERSPECTIVE_WARP_PIXELS;

// ---------------------------------------------------------------------------------------------------
// Quad validation
// ---------------------------------------------------------------------------------------------------

export type QuadRejection =
  'non-finite' | 'duplicate-corners' | 'self-intersecting' | 'collinear-corners' | 'non-convex';

export type QuadValidation =
  Readonly<{ ok: true; area: number; orientation: 1 | -1 }> | Readonly<{ ok: false; reason: QuadRejection }>;

function cross(ox: number, oy: number, ax: number, ay: number, bx: number, by: number): number {
  return (ax - ox) * (by - oy) - (ay - oy) * (bx - ox);
}

function properlyCrosses(a: Point, b: Point, c: Point, d: Point, scale: number): boolean {
  // Orientation values below this are treated as touching/collinear, which `collinear-corners` reports.
  const eps = 1e-12 * scale * scale;
  const d1 = cross(a.x, a.y, b.x, b.y, c.x, c.y);
  const d2 = cross(a.x, a.y, b.x, b.y, d.x, d.y);
  const d3 = cross(c.x, c.y, d.x, d.y, a.x, a.y);
  const d4 = cross(c.x, c.y, d.x, d.y, b.x, b.y);
  const strictlyOpposite = (p: number, q: number) => (p > eps && q < -eps) || (p < -eps && q > eps);
  return strictlyOpposite(d1, d2) && strictlyOpposite(d3, d4);
}

/**
 * A quad is accepted when it is finite, has four distinct corners, does not cross itself (bow-tie), has no
 * three collinear corners and is strictly convex. Concave quads are refused because the plane mask and the
 * "a plane is a perspective image of a rectangle" model both assume a convex face.
 */
export function validateQuad(quad: Quad): QuadValidation {
  const pts = quad;
  if (pts.length !== 4 || !pts.every((p) => Number.isFinite(p.x) && Number.isFinite(p.y))) {
    return { ok: false, reason: 'non-finite' };
  }
  const xs = pts.map((p) => p.x);
  const ys = pts.map((p) => p.y);
  const scale = Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys));
  if (!(scale > 0)) return { ok: false, reason: 'duplicate-corners' };
  for (let i = 0; i < 4; i++) {
    for (let j = i + 1; j < 4; j++) {
      if (Math.hypot(pts[i].x - pts[j].x, pts[i].y - pts[j].y) <= DUPLICATE_RELATIVE * scale) {
        return { ok: false, reason: 'duplicate-corners' };
      }
    }
  }
  if (
    properlyCrosses(pts[0], pts[1], pts[2], pts[3], scale) ||
    properlyCrosses(pts[1], pts[2], pts[3], pts[0], scale)
  ) {
    return { ok: false, reason: 'self-intersecting' };
  }
  let positive = 0;
  let negative = 0;
  for (let i = 0; i < 4; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % 4];
    const c = pts[(i + 2) % 4];
    const turn = cross(a.x, a.y, b.x, b.y, c.x, c.y);
    const sine = Math.abs(turn) / (Math.hypot(b.x - a.x, b.y - a.y) * Math.hypot(c.x - b.x, c.y - b.y));
    if (!(sine > COLLINEAR_SINE)) return { ok: false, reason: 'collinear-corners' };
    if (turn > 0) positive++;
    else negative++;
  }
  if (positive > 0 && negative > 0) return { ok: false, reason: 'non-convex' };
  let area2 = 0;
  for (let i = 0; i < 4; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % 4];
    area2 += a.x * b.y - b.x * a.y;
  }
  return { ok: true, area: Math.abs(area2) / 2, orientation: area2 > 0 ? 1 : -1 };
}

export function quadFromRect(x: number, y: number, width: number, height: number): Quad {
  return [
    { x, y },
    { x: x + width, y },
    { x: x + width, y: y + height },
    { x, y: y + height },
  ];
}

// ---------------------------------------------------------------------------------------------------
// Homography estimation: normalised DLT
// ---------------------------------------------------------------------------------------------------

export type HomographyEstimate =
  | Readonly<{
      ok: true;
      matrix: Homography;
      /** Ratio of the largest to the second-smallest singular value of the normalised design matrix. */
      conditionNumber: number;
      /** Destination-space transfer error of the source points through the matrix, in destination units. */
      rmsError: number;
      maxError: number;
      pairCount: number;
    }>
  | Readonly<{
      ok: false;
      reason:
        | 'length-mismatch'
        | 'too-few-pairs'
        | 'non-finite'
        | 'degenerate-configuration'
        | 'ill-conditioned'
        | 'singular';
      conditionNumber?: number;
    }>;

type Mat3 = readonly [number, number, number, number, number, number, number, number, number];

function multiply3(a: Mat3, b: Mat3): Mat3 {
  const out = new Array<number>(9).fill(0);
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      let sum = 0;
      for (let k = 0; k < 3; k++) sum += a[r * 3 + k] * b[k * 3 + c];
      out[r * 3 + c] = sum;
    }
  }
  return out as unknown as Mat3;
}

/** Hartley normalisation: centroid to the origin, mean distance sqrt(2). Null when all points coincide. */
function hartleyTransform(points: readonly Point[]): { forward: Mat3; inverse: Mat3 } | null {
  let cx = 0;
  let cy = 0;
  for (const p of points) {
    cx += p.x;
    cy += p.y;
  }
  cx /= points.length;
  cy /= points.length;
  let mean = 0;
  for (const p of points) mean += Math.hypot(p.x - cx, p.y - cy);
  mean /= points.length;
  if (!(mean > 0)) return null;
  const s = Math.SQRT2 / mean;
  return {
    forward: [s, 0, -s * cx, 0, s, -s * cy, 0, 0, 1],
    inverse: [1 / s, 0, cx, 0, 1 / s, cy, 0, 0, 1],
  };
}

/** Cyclic Jacobi for a symmetric matrix. Eigenvalues ascending; `vectors[k]` is the unit eigenvector of `values[k]`. */
function symmetricEigen(input: readonly (readonly number[])[]): { values: number[]; vectors: number[][] } {
  const n = input.length;
  const a = input.map((row) => [...row]);
  const v: number[][] = Array.from({ length: n }, (_, i) =>
    Array.from({ length: n }, (__, j): number => (i === j ? 1 : 0))
  );
  let total = 0;
  for (const row of a) for (const value of row) total += value * value;
  for (let sweep = 0; sweep < 100; sweep++) {
    let off = 0;
    for (let p = 0; p < n; p++) for (let q = p + 1; q < n; q++) off += a[p][q] * a[p][q];
    if (off <= 1e-32 * total) break;
    for (let p = 0; p < n; p++) {
      for (let q = p + 1; q < n; q++) {
        if (a[p][q] === 0) continue;
        const theta = (a[q][q] - a[p][p]) / (2 * a[p][q]);
        const t = (theta >= 0 ? 1 : -1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
        const c = 1 / Math.sqrt(t * t + 1);
        const s = t * c;
        for (let k = 0; k < n; k++) {
          const akp = a[k][p];
          const akq = a[k][q];
          a[k][p] = c * akp - s * akq;
          a[k][q] = s * akp + c * akq;
        }
        for (let k = 0; k < n; k++) {
          const apk = a[p][k];
          const aqk = a[q][k];
          a[p][k] = c * apk - s * aqk;
          a[q][k] = s * apk + c * aqk;
        }
        for (let k = 0; k < n; k++) {
          const vkp = v[k][p];
          const vkq = v[k][q];
          v[k][p] = c * vkp - s * vkq;
          v[k][q] = s * vkp + c * vkq;
        }
      }
    }
  }
  const order = Array.from({ length: n }, (_, i) => i).sort((i, j) => a[i][i] - a[j][j] || i - j);
  return {
    values: order.map((i) => a[i][i]),
    vectors: order.map((i) => v.map((row) => row[i])),
  };
}

export type EstimateOptions = Readonly<{ maxConditionNumber?: number }>;

/**
 * Direct linear transform with Hartley normalisation. Four exact pairs give the exact homography; more pairs
 * give the algebraic least-squares fit (the eigenvector of A^T A for the smallest eigenvalue, A being the
 * 2n x 9 design matrix of the normalised points). Normalisation keeps the system well scaled when pixel
 * coordinates are in the thousands, which matters for float32 pipelines.
 *
 * Refused: fewer than four pairs, non-finite input, a point configuration that leaves the null space larger
 * than one dimension (collinear sources), a normalised condition number above `maxConditionNumber`, and a
 * result that is not an invertible homography (for example collinear destinations).
 *
 * The result is scaled so that i = 1 whenever that entry is not negligible, otherwise to unit maximum entry.
 * This is the algebraic fit; it is not the geometric (reprojection) optimum, and it is not robust to outlier
 * pairs. Both are open questions in the brief.
 */
export function estimateHomographyDLT(
  source: readonly Point[],
  destination: readonly Point[],
  options: EstimateOptions = {}
): HomographyEstimate {
  if (source.length !== destination.length) return { ok: false, reason: 'length-mismatch' };
  const n = source.length;
  if (n < 4) return { ok: false, reason: 'too-few-pairs' };
  for (let i = 0; i < n; i++) {
    if (![source[i].x, source[i].y, destination[i].x, destination[i].y].every(Number.isFinite)) {
      return { ok: false, reason: 'non-finite' };
    }
  }
  const ts = hartleyTransform(source);
  const td = hartleyTransform(destination);
  if (!ts || !td) return { ok: false, reason: 'degenerate-configuration' };

  const gram = Array.from({ length: 9 }, () => new Array<number>(9).fill(0));
  const addRow = (row: readonly number[]) => {
    for (let r = 0; r < 9; r++) for (let c = 0; c < 9; c++) gram[r][c] += row[r] * row[c];
  };
  for (let i = 0; i < n; i++) {
    const x = ts.forward[0] * source[i].x + ts.forward[2];
    const y = ts.forward[4] * source[i].y + ts.forward[5];
    const u = td.forward[0] * destination[i].x + td.forward[2];
    const v = td.forward[4] * destination[i].y + td.forward[5];
    addRow([-x, -y, -1, 0, 0, 0, u * x, u * y, u]);
    addRow([0, 0, 0, -x, -y, -1, v * x, v * y, v]);
  }
  const { values, vectors } = symmetricEigen(gram);
  const largest = values[8];
  const second = values[1];
  if (!(largest > 0) || !(second > 1e-24 * largest)) return { ok: false, reason: 'degenerate-configuration' };
  const conditionNumber = Math.sqrt(largest / second);
  const maxCondition = options.maxConditionNumber ?? DEFAULT_MAX_CONDITION_NUMBER;
  if (!(conditionNumber <= maxCondition)) return { ok: false, reason: 'ill-conditioned', conditionNumber };

  const hn = vectors[0] as unknown as Mat3;
  const full = multiply3(td.inverse, multiply3(hn, ts.forward));
  const peak = Math.max(...full.map(Math.abs));
  const divisor = Math.abs(full[8]) > 1e-9 * peak ? full[8] : peak;
  if (!(divisor !== 0) || !Number.isFinite(divisor)) return { ok: false, reason: 'singular', conditionNumber };
  const matrix: Homography = Object.freeze({
    a: full[0] / divisor,
    b: full[1] / divisor,
    c: full[2] / divisor,
    d: full[3] / divisor,
    e: full[4] / divisor,
    f: full[5] / divisor,
    g: full[6] / divisor,
    h: full[7] / divisor,
    i: full[8] / divisor,
  });
  if (!isInvertibleHomography(matrix)) return { ok: false, reason: 'singular', conditionNumber };

  let sumSquares = 0;
  let maxError = 0;
  for (let i = 0; i < n; i++) {
    const mapped = applyHomography(matrix, source[i]);
    if (!mapped) return { ok: false, reason: 'singular', conditionNumber };
    const error = Math.hypot(mapped.x - destination[i].x, mapped.y - destination[i].y);
    sumSquares += error * error;
    maxError = Math.max(maxError, error);
  }
  return { ok: true, matrix, conditionNumber, rmsError: Math.sqrt(sumSquares / n), maxError, pairCount: n };
}

export type QuadHomography =
  | Extract<HomographyEstimate, { ok: true }>
  | Readonly<{ ok: false; reason: 'invalid-source-quad' | 'invalid-destination-quad'; quadReason: QuadRejection }>
  | Extract<HomographyEstimate, { ok: false }>;

/** Homography taking `source` to `destination`, after validating both quads. */
export function quadHomography(source: Quad, destination: Quad): QuadHomography {
  const s = validateQuad(source);
  if (!s.ok) return { ok: false, reason: 'invalid-source-quad', quadReason: s.reason };
  const d = validateQuad(destination);
  if (!d.ok) return { ok: false, reason: 'invalid-destination-quad', quadReason: d.reason };
  return estimateHomographyDLT(source, destination);
}

// ---------------------------------------------------------------------------------------------------
// Planes, modes, shared edges
// ---------------------------------------------------------------------------------------------------

export type PerspectiveWarpMode = 'layout' | 'warp';

export type WarpPlane = Readonly<{ id: string; source: Quad; destination: Quad }>;

export type PerspectiveWarpModel = Readonly<{
  width: number;
  height: number;
  mode: PerspectiveWarpMode;
  planes: readonly WarpPlane[];
}>;

export type ModelRejection =
  | 'wrong-mode'
  | 'unknown-plane'
  | 'duplicate-plane-id'
  | 'bad-corner-index'
  | 'out-of-bounds'
  | 'invalid-quad'
  | 'unsolvable-homography'
  | 'no-planes'
  | 'non-finite';

export type ModelEdit =
  | Readonly<{ ok: true; model: PerspectiveWarpModel }>
  | Readonly<{ ok: false; reason: ModelRejection; planeId?: string; quadReason?: QuadRejection }>;

export function createPerspectiveWarpModel(width: number, height: number): PerspectiveWarpModel {
  if (!(width >= 1) || !(height >= 1) || !Number.isFinite(width) || !Number.isFinite(height)) {
    throw new RangeError('Perspective warp needs a positive image size');
  }
  return { width, height, mode: 'layout', planes: [] };
}

const near = (a: Point, b: Point, tolerance: number) => Math.hypot(a.x - b.x, a.y - b.y) <= tolerance;
const copyQuad = (q: Quad): Quad => [{ ...q[0] }, { ...q[1] }, { ...q[2] }, { ...q[3] }];
const withCorner = (q: Quad, index: number, p: Point): Quad => {
  const corners = [q[0], q[1], q[2], q[3]];
  corners[index] = { x: p.x, y: p.y };
  return corners as unknown as Quad;
};

/** First corner of any plane except `excludePlaneId` within `radius` of `point`, nearest wins; null when none. */
export function snapToCorner(
  model: PerspectiveWarpModel,
  point: Point,
  radius: number,
  excludePlaneId?: string
): Point | null {
  let best: Point | null = null;
  let bestDistance = radius;
  for (const plane of model.planes) {
    if (plane.id === excludePlaneId) continue;
    for (const corner of plane.source) {
      const distance = Math.hypot(corner.x - point.x, corner.y - point.y);
      if (distance <= bestDistance) {
        best = corner;
        bestDistance = distance;
      }
    }
  }
  return best ? { x: best.x, y: best.y } : null;
}

function inBounds(model: PerspectiveWarpModel, q: Quad): boolean {
  return q.every((p) => p.x >= 0 && p.x <= model.width && p.y >= 0 && p.y <= model.height);
}

/** Layout mode: draw a new plane. Its destination starts equal to its source. */
export function addPlane(model: PerspectiveWarpModel, id: string, quad: Quad): ModelEdit {
  if (model.mode !== 'layout') return { ok: false, reason: 'wrong-mode' };
  if (model.planes.some((p) => p.id === id)) return { ok: false, reason: 'duplicate-plane-id', planeId: id };
  const check = validateQuad(quad);
  if (!check.ok) return { ok: false, reason: 'invalid-quad', planeId: id, quadReason: check.reason };
  if (!inBounds(model, quad)) return { ok: false, reason: 'out-of-bounds', planeId: id };
  const plane: WarpPlane = { id, source: copyQuad(quad), destination: copyQuad(quad) };
  return { ok: true, model: { ...model, planes: [...model.planes, plane] } };
}

export function removePlane(model: PerspectiveWarpModel, id: string): ModelEdit {
  if (model.mode !== 'layout') return { ok: false, reason: 'wrong-mode' };
  if (!model.planes.some((p) => p.id === id)) return { ok: false, reason: 'unknown-plane', planeId: id };
  return { ok: true, model: { ...model, planes: model.planes.filter((p) => p.id !== id) } };
}

/**
 * Layout mode: drag one corner of one plane. The corner snaps to the nearest corner of another plane within
 * `snapRadius` (default 0, no snapping), copying its coordinates exactly so the two corners weld. Dragging
 * detaches the corner from planes it was welded to; releasing near them re-welds it. The edit is refused
 * (model unchanged) if the resulting quad is invalid or leaves the image.
 */
export function moveLayoutCorner(
  model: PerspectiveWarpModel,
  planeId: string,
  cornerIndex: number,
  point: Point,
  snapRadius = 0
): ModelEdit {
  if (model.mode !== 'layout') return { ok: false, reason: 'wrong-mode' };
  const plane = model.planes.find((p) => p.id === planeId);
  if (!plane) return { ok: false, reason: 'unknown-plane', planeId };
  if (!Number.isInteger(cornerIndex) || cornerIndex < 0 || cornerIndex > 3)
    return { ok: false, reason: 'bad-corner-index', planeId };
  if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) return { ok: false, reason: 'non-finite', planeId };
  const target = (snapRadius > 0 ? snapToCorner(model, point, snapRadius, planeId) : null) ?? point;
  const source = withCorner(plane.source, cornerIndex, target);
  const check = validateQuad(source);
  if (!check.ok) return { ok: false, reason: 'invalid-quad', planeId, quadReason: check.reason };
  if (!inBounds(model, source)) return { ok: false, reason: 'out-of-bounds', planeId };
  const next: WarpPlane = { id: plane.id, source, destination: copyQuad(source) };
  return { ok: true, model: { ...model, planes: model.planes.map((p) => (p.id === planeId ? next : p)) } };
}

/** Switch to warp mode. Requires at least one plane and a solvable homography for each. Sources freeze here. */
export function enterWarpMode(model: PerspectiveWarpModel): ModelEdit {
  if (model.mode === 'warp') return { ok: true, model };
  if (model.planes.length === 0) return { ok: false, reason: 'no-planes' };
  for (const plane of model.planes) {
    const h = quadHomography(plane.source, plane.destination);
    if (!h.ok) return { ok: false, reason: 'unsolvable-homography', planeId: plane.id };
  }
  return { ok: true, model: { ...model, mode: 'warp' } };
}

/** Switch back to layout mode. Decision: every destination resets to its source, discarding the warp. */
export function enterLayoutMode(model: PerspectiveWarpModel): PerspectiveWarpModel {
  return {
    ...model,
    mode: 'layout',
    planes: model.planes.map((p) => ({ id: p.id, source: p.source, destination: copyQuad(p.source) })),
  };
}

/**
 * Warp mode: drag one destination corner. Every other plane whose SOURCE corner coincides with this plane's
 * source corner (a welded vertex) moves its destination corner to the same place, so welded planes keep the
 * shared edge endpoints identical. The edit is atomic: if any affected plane ends up with an invalid
 * destination quad or an unsolvable homography, nothing changes and the offending plane is reported.
 */
export function moveWarpCorner(
  model: PerspectiveWarpModel,
  planeId: string,
  cornerIndex: number,
  point: Point,
  weldTolerance = WELD_TOLERANCE
): ModelEdit {
  if (model.mode !== 'warp') return { ok: false, reason: 'wrong-mode' };
  const plane = model.planes.find((p) => p.id === planeId);
  if (!plane) return { ok: false, reason: 'unknown-plane', planeId };
  if (!Number.isInteger(cornerIndex) || cornerIndex < 0 || cornerIndex > 3)
    return { ok: false, reason: 'bad-corner-index', planeId };
  if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) return { ok: false, reason: 'non-finite', planeId };
  const vertex = plane.source[cornerIndex];
  const planes: WarpPlane[] = [];
  for (const candidate of model.planes) {
    let destination = candidate.destination;
    if (candidate.id === planeId) {
      destination = withCorner(destination, cornerIndex, point);
    } else {
      candidate.source.forEach((corner, j) => {
        if (near(corner, vertex, weldTolerance)) destination = withCorner(destination, j, point);
      });
    }
    if (destination !== candidate.destination) {
      const check = validateQuad(destination);
      if (!check.ok) return { ok: false, reason: 'invalid-quad', planeId: candidate.id, quadReason: check.reason };
      if (!quadHomography(candidate.source, destination).ok) {
        return { ok: false, reason: 'unsolvable-homography', planeId: candidate.id };
      }
    }
    planes.push(destination === candidate.destination ? candidate : { ...candidate, destination });
  }
  return { ok: true, model: { ...model, planes } };
}

export type SharedEdge = Readonly<{
  a: Readonly<{ planeId: string; edge: number }>;
  b: Readonly<{ planeId: string; edge: number }>;
}>;

function edgesCoincide(p: Quad, i: number, q: Quad, j: number, tolerance: number): boolean {
  const p0 = p[i];
  const p1 = p[(i + 1) % 4];
  const q0 = q[j];
  const q1 = q[(j + 1) % 4];
  return (near(p0, q0, tolerance) && near(p1, q1, tolerance)) || (near(p0, q1, tolerance) && near(p1, q0, tolerance));
}

/**
 * Edges two planes share: both end points coincide (either direction) in the source quads. With
 * `requireDestination` (the default) the destination edges must coincide too; the renderer uses that so an
 * edge that has been pulled apart is treated as two free edges instead of a seam.
 */
export function findSharedEdges(
  planes: readonly WarpPlane[],
  tolerance = WELD_TOLERANCE,
  requireDestination = true
): SharedEdge[] {
  const shared: SharedEdge[] = [];
  for (let ia = 0; ia < planes.length; ia++) {
    for (let ib = ia + 1; ib < planes.length; ib++) {
      for (let i = 0; i < 4; i++) {
        for (let j = 0; j < 4; j++) {
          if (!edgesCoincide(planes[ia].source, i, planes[ib].source, j, tolerance)) continue;
          if (requireDestination && !edgesCoincide(planes[ia].destination, i, planes[ib].destination, j, tolerance))
            continue;
          shared.push({ a: { planeId: planes[ia].id, edge: i }, b: { planeId: planes[ib].id, edge: j } });
        }
      }
    }
  }
  return shared;
}

// ---------------------------------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------------------------------

export type PerspectiveWarpRenderOptions = Readonly<{
  /** Cross-fade width in pixels over shared edges (values below 1 are raised to 1). Free edges always use 1. */
  blendWidth?: number;
  /** What shows outside every plane: nothing, or the untouched source image. Default `transparent`. */
  outside?: 'transparent' | 'source';
  /**
   * Polled before each plane and between rows; once aborted the render throws `OperationAbortedError`. The render is
   * synchronous, so the poll cannot let a click or a timer run: a user cancel needs a worker that is terminated.
   */
  signal?: AbortSignal;
}>;

function makeImageData(width: number, height: number): ImageData {
  return { data: new Uint8ClampedArray(width * height * 4), width, height, colorSpace: 'srgb' } as ImageData;
}

/**
 * Entries within 1e-9 of a whole number are made exact. The DLT returns a unit scale as 1 + epsilon, which makes the
 * resampler supersample 2x2 and blur a plane that was only moved by whole pixels, turned a quarter, or left alone.
 */
function snapNearIntegers(m: Homography, extent: number): Homography {
  // Only the usual scaling, `i` = 1: when the origin maps to infinity the entries are scaled by their largest instead.
  if (Math.abs(m.i - 1) >= NEAR_INTEGER) return m;
  const snap = (value: number) => (Math.abs(value - Math.round(value)) < NEAR_INTEGER ? Math.round(value) : value);
  // `g` and `h` multiply a coordinate, so what rounding them away would move grows with the image.
  const flatten = (value: number) => (Math.abs(value) * extent < NEAR_INTEGER ? 0 : value);
  return {
    a: snap(m.a),
    b: snap(m.b),
    c: snap(m.c),
    d: snap(m.d),
    e: snap(m.e),
    f: snap(m.f),
    g: flatten(m.g),
    h: flatten(m.h),
    i: snap(m.i),
  };
}

function translateInput(m: Homography, x0: number, y0: number): Homography {
  return {
    a: m.a,
    b: m.b,
    c: m.a * x0 + m.b * y0 + m.c,
    d: m.d,
    e: m.e,
    f: m.d * x0 + m.e * y0 + m.f,
    g: m.g,
    h: m.h,
    i: m.g * x0 + m.h * y0 + m.i,
  };
}

const clamp01 = (value: number) => (value < 0 ? 0 : value > 1 ? 1 : value);

const renderBlendWidth = (options: PerspectiveWarpRenderOptions) =>
  Math.max(1, options.blendWidth ?? DEFAULT_BLEND_WIDTH);

const tileMargin = (options: PerspectiveWarpRenderOptions) => Math.ceil(renderBlendWidth(options) / 2) + 1;

/** The part of the image one plane is resampled over. */
function tileBounds(destination: Quad, margin: number, width: number, height: number) {
  return {
    x0: Math.max(0, Math.floor(Math.min(...destination.map((p) => p.x))) - margin),
    y0: Math.max(0, Math.floor(Math.min(...destination.map((p) => p.y))) - margin),
    x1: Math.min(width, Math.ceil(Math.max(...destination.map((p) => p.x))) + margin),
    y1: Math.min(height, Math.ceil(Math.max(...destination.map((p) => p.y))) + margin),
  };
}

/** `resampleThroughHomography` into `tile`, polling `signal` after every row. */
function resampleTile(source: ImageData, tile: ImageData, inverse: Homography, signal: AbortSignal | undefined) {
  resampleThroughHomographyRowByRow(
    source,
    {
      createImageData: makeImageData,
      putImageData: (row, _x, y) => {
        tile.data.set(row.data, y * tile.width * 4);
        throwIfAborted(signal);
      },
    },
    tile.width,
    tile.height,
    inverse
  );
}

/** Everything about one plane that can refuse the render, worked out before anything is allocated. */
function preparePlane(plane: WarpPlane, extent: number) {
  const estimate = quadHomography(plane.source, plane.destination);
  const inverse = estimate.ok ? invertHomography(snapNearIntegers(estimate.matrix, extent)) : null;
  if (!inverse) throw new RangeError(`Perspective warp plane "${plane.id}" has no solvable homography`);
  const validation = validateQuad(plane.destination);
  if (!validation.ok) throw new RangeError(`Perspective warp plane "${plane.id}" has an invalid destination quad`);
  return { plane, inverse, orientation: validation.orientation };
}

/**
 * Render the model over `source`.
 *
 * Layout mode (and an empty model) returns an untouched copy: layout only draws overlays. In warp mode each
 * plane's homography is estimated by DLT from its source/destination quads, inverted, and handed to
 * `resampleThroughHomography`, so every output pixel of a plane comes from exactly one bilinear (area-
 * subsampled where minifying) resampling of the ORIGINAL pixels; warped planes are never resampled twice.
 * The plane image is not clipped to its quad before sampling, so near a shared edge the plane extends a
 * little past it and the cross-fade has real content on both sides.
 *
 * Mask rule. Each plane has a per-edge coverage ramp `clamp(0.5 + s / width)` on the signed inward distance
 * `s` (pixels) of the pixel centre to the edge line; the plane mask is the product over its four edges. A
 * free edge uses width 1 (box anti-aliasing). A shared edge uses `blendWidth`. The two planes on a shared
 * edge see opposite `s`, so their ramps sum to exactly 1 and an opaque image has no seam, gap or double
 * coverage there. Near a shared vertex the product of two ramps is not a partition of unity; that is a
 * known limitation. If total mask weight exceeds 1 it is normalised to 1.
 *
 * Accumulation is premultiplied in float64 and converted to bytes once. Planes are sampled through an 8-bit
 * intermediate image (the existing resampler's output), so each plane contributes one extra 8-bit rounding.
 * Homography entries within 1e-9 of a whole number are made exact, so a plane that is unwarped, moved by whole
 * pixels or turned a quarter reproduces its source pixels byte for byte.
 *
 * Refuses with `RangeError`, before allocating: a size that is not the model's or not a positive whole number, an image
 * above `MAX_PERSPECTIVE_WARP_PIXELS` or whose byte length does not match it, more than `MAX_PERSPECTIVE_WARP_PLANES`
 * planes, an unknown mode, duplicate plane IDs, a `blendWidth` that is not finite, a plane that cannot be solved,
 * or plane tiles that add up to more than `MAX_PERSPECTIVE_WARP_TILE_PIXELS`.
 */
export function renderPerspectiveWarp(
  source: ImageData,
  model: PerspectiveWarpModel,
  options: PerspectiveWarpRenderOptions = {}
): ImageData {
  const { width, height } = source;
  if (width !== model.width || height !== model.height) {
    throw new RangeError('Perspective warp model size does not match the source image');
  }
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    throw new RangeError(`Perspective warp needs a whole positive image size, got ${width} by ${height}`);
  }
  if (width * height > MAX_PERSPECTIVE_WARP_PIXELS) {
    throw new RangeError(`Perspective warp image of ${width * height} pixels exceeds ${MAX_PERSPECTIVE_WARP_PIXELS}`);
  }
  if (model.planes.length > MAX_PERSPECTIVE_WARP_PLANES) {
    throw new RangeError(
      `Perspective warp got ${model.planes.length} planes, more than ${MAX_PERSPECTIVE_WARP_PLANES}`
    );
  }
  if (options.blendWidth !== undefined && !Number.isFinite(options.blendWidth)) {
    throw new RangeError(`Perspective warp needs a finite blend width, got ${options.blendWidth}`);
  }
  const { signal } = options;
  throwIfAborted(signal);
  if (model.mode !== 'layout' && model.mode !== 'warp') {
    throw new RangeError('Perspective warp needs layout or warp mode');
  }
  const planeIds = new Set<string>();
  for (const plane of model.planes) {
    if (planeIds.has(plane.id)) throw new RangeError(`Perspective warp plane ID "${plane.id}" is duplicated`);
    planeIds.add(plane.id);
  }
  const prepared =
    model.mode === 'warp' ? model.planes.map((plane) => preparePlane(plane, Math.max(width, height))) : [];
  const margin = tileMargin(options);
  let tilePixels = 0;
  for (const { plane } of prepared) {
    const { x0, y0, x1, y1 } = tileBounds(plane.destination, margin, width, height);
    tilePixels += Math.max(0, x1 - x0) * Math.max(0, y1 - y0);
  }
  if (tilePixels > MAX_PERSPECTIVE_WARP_TILE_PIXELS) {
    throw new RangeError(
      `Perspective warp plane tiles cover ${tilePixels} pixels, more than ${MAX_PERSPECTIVE_WARP_TILE_PIXELS}`
    );
  }
  if (source.data.length !== width * height * 4) {
    throw new RangeError(`Perspective warp source holds ${source.data.length} bytes, not ${width * height * 4}`);
  }
  const output = makeImageData(width, height);
  if (model.mode === 'layout' || model.planes.length === 0) {
    output.data.set(source.data);
    return output;
  }
  const blendWidth = renderBlendWidth(options);
  const outside = options.outside ?? 'transparent';

  const shared = findSharedEdges(model.planes);
  const edgeWidth = new Map<string, number[]>();
  for (const plane of model.planes) edgeWidth.set(plane.id, [1, 1, 1, 1]);
  for (const edge of shared) {
    edgeWidth.get(edge.a.planeId)![edge.a.edge] = blendWidth;
    edgeWidth.get(edge.b.planeId)![edge.b.edge] = blendWidth;
  }

  const pixels = width * height;
  const accR = new Float64Array(pixels);
  const accG = new Float64Array(pixels);
  const accB = new Float64Array(pixels);
  const accA = new Float64Array(pixels);
  const weight = new Float64Array(pixels);

  for (const { plane, inverse, orientation } of prepared) {
    throwIfAborted(signal);
    const dest = plane.destination;
    const { x0, y0, x1, y1 } = tileBounds(dest, margin, width, height);
    if (x1 <= x0 || y1 <= y0) continue;

    const tile = makeImageData(x1 - x0, y1 - y0);
    resampleTile(source, tile, translateInput(inverse, x0, y0), signal);

    const widths = edgeWidth.get(plane.id)!;
    const lengths = [0, 1, 2, 3].map((i) =>
      Math.hypot(dest[(i + 1) % 4].x - dest[i].x, dest[(i + 1) % 4].y - dest[i].y)
    );
    for (let y = y0; y < y1; y++) {
      throwIfAborted(signal);
      for (let x = x0; x < x1; x++) {
        const px = x + 0.5;
        const py = y + 0.5;
        let mask = 1;
        for (let i = 0; i < 4 && mask > 0; i++) {
          const a = dest[i];
          const b = dest[(i + 1) % 4];
          const inward = (orientation * ((b.x - a.x) * (py - a.y) - (b.y - a.y) * (px - a.x))) / lengths[i];
          mask *= clamp01(0.5 + inward / widths[i]);
        }
        if (mask <= 0) continue;
        const t = ((y - y0) * (x1 - x0) + (x - x0)) * 4;
        const alpha = tile.data[t + 3] / 255;
        const index = y * width + x;
        weight[index] += mask;
        const premult = mask * alpha;
        accA[index] += premult;
        accR[index] += premult * tile.data[t];
        accG[index] += premult * tile.data[t + 1];
        accB[index] += premult * tile.data[t + 2];
      }
    }
  }

  for (let index = 0; index < pixels; index++) {
    if (index % width === 0) throwIfAborted(signal);
    const o = index * 4;
    let total = weight[index];
    let r = accR[index];
    let g = accG[index];
    let b = accB[index];
    let a = accA[index];
    if (total > 1) {
      r /= total;
      g /= total;
      b /= total;
      a /= total;
      total = 1;
    }
    if (outside === 'source' && total < 1) {
      const rest = 1 - total;
      const sourceAlpha = (source.data[o + 3] / 255) * rest;
      a += sourceAlpha;
      r += sourceAlpha * source.data[o];
      g += sourceAlpha * source.data[o + 1];
      b += sourceAlpha * source.data[o + 2];
    }
    if (!(a > 0)) continue;
    output.data[o] = r / a;
    output.data[o + 1] = g / a;
    output.data[o + 2] = b / a;
    output.data[o + 3] = Math.min(1, a) * 255;
  }
  return output;
}
