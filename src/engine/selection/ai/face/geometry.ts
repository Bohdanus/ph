/**
 * PEWORK-1026: small polygon helpers shared by validation and rasterization. Pure, allocation-light, no throws.
 */
import type { Point } from '../../../../contexts/general-types.ts';
import type { Box } from './types.ts';

/** Signed shoelace area (positive for clockwise in y-down coordinates). */
export function signedArea(points: readonly Point[]): number {
  let twice = 0;
  for (let i = 0, j = points.length - 1; i < points.length; j = i, i += 1) {
    twice += points[j]!.x * points[i]!.y - points[i]!.x * points[j]!.y;
  }
  return twice / 2;
}

export function boundsOf(points: readonly Point[]): Box {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const { x, y } of points) {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

/** Intersection over union of two axis-aligned boxes; 0 when the union is empty. */
export function boxIoU(a: Box, b: Box): number {
  const ix = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x));
  const iy = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
  const intersection = ix * iy;
  const union = a.width * a.height + b.width * b.height - intersection;
  return union > 0 ? intersection / union : 0;
}

/**
 * Sutherland-Hodgman clip of a polygon to the axis-aligned rectangle [x0, x1] x [y0, y1]. The rectangle is convex,
 * so the result is exact for any input polygon (a concave input may gain zero-area boundary edges, which contribute
 * nothing to area).
 */
export function clipPolygonToRect(points: readonly Point[], x0: number, y0: number, x1: number, y1: number): Point[] {
  type Side = (p: Point) => number;
  const sides: { inside: Side }[] = [
    { inside: (p) => p.x - x0 },
    { inside: (p) => x1 - p.x },
    { inside: (p) => p.y - y0 },
    { inside: (p) => y1 - p.y },
  ];
  let output: Point[] = points.map((p) => ({ x: p.x, y: p.y }));
  for (const side of sides) {
    const input = output;
    output = [];
    if (input.length === 0) break;
    for (let i = 0; i < input.length; i += 1) {
      const current = input[i]!;
      const previous = input[(i + input.length - 1) % input.length]!;
      const dc = side.inside(current);
      const dp = side.inside(previous);
      if (dc >= 0) {
        if (dp < 0) output.push(lerpAt(previous, current, dp, dc));
        output.push(current);
      } else if (dp >= 0) {
        output.push(lerpAt(previous, current, dp, dc));
      }
    }
  }
  return output;
}

/** The point on segment a-b where the signed distance crosses zero (da and db have opposite signs). */
function lerpAt(a: Point, b: Point, da: number, db: number): Point {
  const t = da / (da - db);
  return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
}

function orientation(a: Point, b: Point, c: Point): number {
  return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
}

function onSegment(a: Point, b: Point, p: Point): boolean {
  return (
    Math.min(a.x, b.x) <= p.x && p.x <= Math.max(a.x, b.x) && Math.min(a.y, b.y) <= p.y && p.y <= Math.max(a.y, b.y)
  );
}

/** Closed-segment intersection test (touching and collinear overlap count). */
export function segmentsIntersect(a: Point, b: Point, c: Point, d: Point): boolean {
  const o1 = Math.sign(orientation(a, b, c));
  const o2 = Math.sign(orientation(a, b, d));
  const o3 = Math.sign(orientation(c, d, a));
  const o4 = Math.sign(orientation(c, d, b));
  if (o1 !== o2 && o3 !== o4) return true;
  if (o1 === 0 && onSegment(a, b, c)) return true;
  if (o2 === 0 && onSegment(a, b, d)) return true;
  if (o3 === 0 && onSegment(c, d, a)) return true;
  if (o4 === 0 && onSegment(c, d, b)) return true;
  return false;
}

/**
 * Whether a closed polygon is simple: no two non-adjacent edges meet, and no two adjacent edges fold back onto each
 * other. O(n^2) for the 36-edge oval. Assumes no repeated consecutive vertex (checked before).
 */
export function isSimplePolygon(points: readonly Point[]): boolean {
  const n = points.length;
  if (n < 3) return false;
  for (let i = 0; i < n; i += 1) {
    const a = points[i]!;
    const b = points[(i + 1) % n]!;
    const c = points[(i + 2) % n]!;
    // Adjacent edges a-b and b-c fold back when collinear and c lies on a-b (or a on b-c).
    if (orientation(a, b, c) === 0 && (onSegment(a, b, c) || onSegment(b, c, a))) return false;
    for (let j = i + 2; j < n; j += 1) {
      if (i === 0 && j === n - 1) continue; // edges 0 and n-1 share vertex 0
      if (segmentsIntersect(a, b, points[j]!, points[(j + 1) % n]!)) return false;
    }
  }
  return true;
}
