import { describe, expect, it } from 'vitest';
import { validateMesh, validateSilhouette, type Point2 } from '../puppet-warp-arap.ts';

/**
 * Tripwires for the double-precision limit of the topology validators (defects that exist before and after the
 * reviewed change). Integer coordinates make every cross
 * product exact while each product of two coordinate differences stays below 2^53 (differences up to 94,906,265).
 * Beyond that the rounded products can collapse a small non-zero orientation to zero, and the validators then
 * misjudge near-degenerate configurations. Each `it.fails` below states the CORRECT result; it passes while the
 * defect exists and turns red when the defect is fixed, at which point remove the `.fails`.
 *
 * Exact values are recomputed here with BigInt so the geometry is not taken on trust.
 */

const exactCross = (a: Point2, b: Point2, c: Point2): bigint =>
  (BigInt(b.x) - BigInt(a.x)) * (BigInt(c.y) - BigInt(a.y)) - (BigInt(b.y) - BigInt(a.y)) * (BigInt(c.x) - BigInt(a.x));
const exactArea2 = (ring: readonly Point2[]): bigint =>
  ring.reduce((sum, a, i) => {
    const b = ring[(i + 1) % ring.length];
    return sum + BigInt(a.x) * BigInt(b.y) - BigInt(b.x) * BigInt(a.y);
  }, 0n);
const codes = (issues: readonly { code: string }[]): string[] => issues.map((issue) => issue.code);

/** A valid counter-clockwise ring whose orientations differ by exactly one from zero: [(0,0),(k-1,k),(k-2,k-1),(-10,0)]. */
const slender = (k: number): Point2[] => [
  { x: 0, y: 0 },
  { x: k - 1, y: k },
  { x: k - 2, y: k - 1 },
  { x: -10, y: 0 },
];
/** A bow-tie: edges AB and CD cross properly, with orientations -n, +m, +m, -n (twice area positive). */
const crossing = (k: number, n: number, m: number): Point2[] => [
  { x: 0, y: 0 },
  { x: k - 1, y: k },
  { x: k - 1 + n, y: k + n },
  { x: -m, y: -m },
];

describe('silhouette predicates are exact while every product of differences is below 2^53', () => {
  const SAFE = 90_000_000; // 90e6 squared is 8.1e15, below 2^53 = 9.007e15

  it('accepts the slender valid ring and refuses the bow-tie', () => {
    expect(exactArea2(slender(SAFE))).toBeGreaterThan(0n);
    expect(validateSilhouette({ regions: [{ outer: slender(SAFE), holes: [] }] })).toEqual([]);
    const ring = crossing(SAFE, 24, 635);
    expect(exactArea2(ring)).toBeGreaterThan(0n);
    expect(codes(validateSilhouette({ regions: [{ outer: ring, holes: [] }] }))).toEqual(['ring-self-intersection']);
  });
});

describe('silhouette predicates at the documented +/-1e9 extent (open defect)', () => {
  it.fails('accepts a valid ring whose orientations differ by one from zero', () => {
    const ring = slender(1_000_000_000);
    expect(exactCross(ring[0], ring[1], ring[2])).toBe(1n);
    expect(exactArea2(ring)).toBe(9_999_999_991n);
    expect(validateSilhouette({ regions: [{ outer: ring, holes: [] }] })).toEqual([]);
  });
});

describe('rest mesh overlap at the documented +/-1e9 extent (open defect)', () => {
  /** A big triangle and a small one whose corner pokes one unit of cross product across the big triangle's long edge. */
  const pokingMesh = (k: number, depth: number) => {
    const p = { x: 0, y: 0 };
    const q = { x: k - 1, y: k };
    const s = { x: 0, y: k };
    const corner = { x: k - 1 - depth, y: k - depth }; // exact orientation of (p, q, corner) is +depth
    return {
      vertices: [p, s, q, corner, { x: corner.x, y: corner.y - 1000 }, { x: corner.x + 1000, y: corner.y }],
      triangles: [
        [0, 2, 1],
        [3, 4, 5],
      ] as [number, number, number][],
    };
  };

  it('refuses the overlap while the products are exact', () => {
    const mesh = pokingMesh(90_000_000, 1);
    expect(codes(validateMesh(mesh))).toEqual(['overlapping-triangles']);
  });

  it.fails('refuses a corner that crosses the long edge by one unit of cross product at extent 1e9', () => {
    const mesh = pokingMesh(999_997_000, 1);
    expect(exactCross(mesh.vertices[0], mesh.vertices[2], mesh.vertices[3])).toBe(1n);
    expect(codes(validateMesh(mesh))).toEqual(['overlapping-triangles']);
  });
});
