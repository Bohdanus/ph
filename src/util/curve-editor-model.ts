import { MAX_CURVE_KNOTS } from './curves-adjust.ts';
import { normalizeCurveKnots, type CurveKnot } from './pchip-curve.ts';

/**
 * Pure edit operations behind the Curves panel, kept apart from the pointer handling so the rules
 * are testable without a DOM. Every function returns new data and never mutates its input.
 *
 * Rules: the first and last knots stay on x = 0 and x = 1 and only move vertically; interior knots
 * stay strictly between their neighbours (by `MIN_KNOT_GAP`) so the curve remains a function of x;
 * no curve has more than `MAX_CURVE_KNOTS` knots.
 */

export const MIN_KNOT_GAP = 1 / 255;

const clamp01 = (value: number): number => Math.min(1, Math.max(0, Number.isFinite(value) ? value : 0));

/** Start from valid, sorted, bounded knots, whatever the stored data held. */
export function editableKnots(knots: ReadonlyArray<CurveKnot>): CurveKnot[] {
  return normalizeCurveKnots(knots).slice(0, MAX_CURVE_KNOTS);
}

export function moveKnot(knots: ReadonlyArray<CurveKnot>, index: number, x: number, y: number): CurveKnot[] {
  const next = knots.map((knot): CurveKnot => [knot[0], knot[1]]);
  if (index < 0 || index >= next.length) return next;
  const last = next.length - 1;
  const clampedY = clamp01(y);
  if (index === 0 || index === last) {
    next[index] = [next[index]![0], clampedY];
    return next;
  }
  const low = next[index - 1]![0] + MIN_KNOT_GAP;
  const high = next[index + 1]![0] - MIN_KNOT_GAP;
  next[index] = [Math.min(high, Math.max(low, clamp01(x))), clampedY];
  return next;
}

/**
 * Insert a knot at (x, y). Returns the new list and the new knot's index, or the unchanged list and
 * `null` when the curve is full or x is within `MIN_KNOT_GAP` of an existing knot.
 */
export function insertKnot(
  knots: ReadonlyArray<CurveKnot>,
  x: number,
  y: number
): { knots: CurveKnot[]; index: number | null } {
  const next = knots.map((knot): CurveKnot => [knot[0], knot[1]]);
  const cx = clamp01(x);
  if (next.length >= MAX_CURVE_KNOTS) return { knots: next, index: null };
  if (next.some((knot) => Math.abs(knot[0] - cx) < MIN_KNOT_GAP)) return { knots: next, index: null };
  let position = next.findIndex((knot) => knot[0] > cx);
  if (position === -1) position = next.length;
  next.splice(position, 0, [cx, clamp01(y)]);
  return { knots: next, index: position };
}

/** Remove an interior knot. The two end knots, and any index out of range, are left alone. */
export function removeKnot(knots: ReadonlyArray<CurveKnot>, index: number): CurveKnot[] {
  const next = knots.map((knot): CurveKnot => [knot[0], knot[1]]);
  if (index <= 0 || index >= next.length - 1) return next;
  next.splice(index, 1);
  return next;
}

/** Index of the knot closest to (x, y) within `radius` in curve space, or null. */
export function nearestKnot(knots: ReadonlyArray<CurveKnot>, x: number, y: number, radius: number): number | null {
  let best: number | null = null;
  let bestDistance = radius;
  knots.forEach((knot, index) => {
    const distance = Math.hypot(knot[0] - x, knot[1] - y);
    if (distance <= bestDistance) {
      best = index;
      bestDistance = distance;
    }
  });
  return best;
}
