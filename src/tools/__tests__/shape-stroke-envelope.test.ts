import { describe, expect, it } from 'vitest';
import { shapeGeometryBounds, type ShapeGeometry, type ShapeLineCap } from '../shape.ts';
import type { Point } from '../../contexts/general-types.ts';

// Geometric oracle for a straight stroke, independent of the allocation's symmetric padding.
// A square cap extends the end by half the width along the tangent; its four corners are
// the extreme points of a rotated rectangle. A butt cap has no tangent extension. A round
// cap is a semicircle, bounded by the endpoint disk and the normal offsets of the segment.
function strokeExtrema({ start, end }: ShapeGeometry, width: number, cap: ShapeLineCap): Point[] {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const length = Math.hypot(dx, dy);
  const tangent = { x: dx / length, y: dy / length };
  const normal = { x: -tangent.y, y: tangent.x };
  const radius = width / 2;
  if (cap === 'round') {
    return [start, end].flatMap((point) => [
      { x: point.x - radius, y: point.y },
      { x: point.x + radius, y: point.y },
      { x: point.x, y: point.y - radius },
      { x: point.x, y: point.y + radius },
    ]);
  }
  return [start, end].flatMap((point, index) => {
    const extension = cap === 'square' ? (index === 0 ? -radius : radius) : 0;
    return [-radius, radius].map((offset) => ({
      x: point.x + tangent.x * extension + normal.x * offset,
      y: point.y + tangent.y * extension + normal.y * offset,
    }));
  });
}

const caps = ['butt', 'round', 'square'] as const;
const deltas = [
  { x: 30, y: 0 },
  { x: 30, y: 11 },
  { x: 19, y: 19 },
  { x: 0, y: 30 },
  { x: -11, y: 30 },
  { x: -30, y: -11 },
  { x: 11, y: -30 },
];

describe('straight shape stroke allocation envelope (PEWORK-1324)', () => {
  it.each(caps)('contains analytic %s cap extrema including after integer rebase', (lineCap) => {
    for (const width of [0.5, 1, 7.5, 20]) {
      for (const delta of deltas) {
        const start = { x: -12.25, y: 8.75 };
        const end = { x: start.x + delta.x, y: start.y + delta.y };
        const geometry = { start, end };
        const options = { figure: 'line', lineCap } as const;
        const bounds = shapeGeometryBounds(geometry, width, options);
        expect(bounds.width).toBeGreaterThan(0);
        expect(bounds.height).toBeGreaterThan(0);
        expect(Object.values(bounds).every(Number.isInteger)).toBe(true);
        expect(shapeGeometryBounds({ start: end, end: start }, width, options)).toEqual(bounds);

        for (const point of strokeExtrema(geometry, width, lineCap)) {
          // One logical pixel of slack on all sides; test actual cap corners rather than a
          // second implementation of shapeGeometryBounds's projection formula.
          const x = point.x - bounds.x;
          const y = point.y - bounds.y;
          expect(x).toBeGreaterThanOrEqual(1 - 1e-9);
          expect(y).toBeGreaterThanOrEqual(1 - 1e-9);
          expect(x).toBeLessThanOrEqual(bounds.width - 1 + 1e-9);
          expect(y).toBeLessThanOrEqual(bounds.height - 1 + 1e-9);
        }
        const offset = { x: 41, y: -67 };
        const translate = (point: Point) => ({ x: point.x + offset.x, y: point.y + offset.y });
        expect(shapeGeometryBounds({ start: translate(start), end: translate(end) }, width, options)).toEqual({
          ...bounds,
          x: bounds.x + offset.x,
          y: bounds.y + offset.y,
        });
      }
    }
  });
});
