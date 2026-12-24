import { describe, expect, it } from 'vitest';
import { correctionAt, solvePoissonCorrection } from '../poisson-blend.ts';

type Point = [number, number];

const solve = (
  width: number,
  height: number,
  points: Point[],
  border: Array<[number, number, number, number, number]>,
  transparentGuidance: Point[] = [],
  workBudget?: number
) => {
  const destination = new Uint8ClampedArray(width * height * 4);
  for (const [x, y, r, g, b] of border) destination.set([r, g, b, 255], (y * width + x) * 4);
  const contains = (list: Point[], x: number, y: number) => list.some(([px, py]) => px === x && py === y);
  return solvePoissonCorrection({
    width,
    height,
    span: { left: 0, top: 0, right: width - 1, bottom: height - 1 },
    isInside: (x, y) => contains(points, x, y),
    destination,
    guidance: (x, y, out) => {
      out[0] = out[1] = out[2] = 50;
      out[3] = contains(transparentGuidance, x, y) ? 0 : 255;
    },
    workBudget,
  });
};

describe('Poisson connected components', () => {
  it('keeps an isolated unanchored pixel neutral beside an anchored one', () => {
    const result = solve(
      5,
      1,
      [
        [1, 0],
        [3, 0],
      ],
      [[0, 0, 100, 120, 30]]
    )!;
    expect(result.converged).toBe(true);
    expect([0, 1, 2].map((c) => correctionAt(result, 1, 0, c))).toEqual([50, 70, -20]);
    expect([0, 1, 2].map((c) => correctionAt(result, 3, 0, c))).toEqual([0, 0, 0]);
  });

  it('solves a varying border independently of a disconnected zero-degree component', () => {
    const border: Array<[number, number, number, number, number]> = [
      [0, 0, 100, 80, 60],
      [3, 0, 200, 140, 70],
    ];
    const alone = solve(
      7,
      1,
      [
        [1, 0],
        [2, 0],
      ],
      border
    )!;
    const together = solve(
      7,
      1,
      [
        [1, 0],
        [2, 0],
        [5, 0],
      ],
      border
    )!;
    expect(alone.converged).toBe(true);
    expect(together.converged).toBe(true);
    for (const x of [1, 2])
      for (let c = 0; c < 3; c += 1)
        expect(correctionAt(together, x, 0, c)).toBeCloseTo(correctionAt(alone, x, 0, c), 4);
    expect(correctionAt(together, 1, 0, 0)).toBeCloseTo(250 / 3, 4);
    expect(correctionAt(together, 2, 0, 0)).toBeCloseTo(350 / 3, 4);
    expect([0, 1, 2].map((c) => correctionAt(together, 5, 0, c))).toEqual([0, 0, 0]);
  });

  it('treats diagonal contact as separate and ignores transparent guidance or destination borders', () => {
    const result = solve(
      4,
      4,
      [
        [1, 1],
        [2, 2],
        [3, 2],
      ],
      [
        [0, 1, 100, 100, 100],
        [2, 1, 220, 220, 220],
      ],
      [[2, 1]]
    )!;
    expect(result.converged).toBe(true);
    expect(correctionAt(result, 1, 1, 0)).toBe(50);
    expect(correctionAt(result, 2, 2, 0)).toBe(0);
    expect(correctionAt(result, 3, 2, 0)).toBe(0);
  });

  it('keeps every component neutral when there is no usable border', () => {
    const result = solve(
      5,
      2,
      [
        [0, 0],
        [0, 1],
        [4, 0],
      ],
      []
    )!;
    expect(result.converged).toBe(true);
    expect(Array.from(result.data).every((v) => v === 0)).toBe(true);
    expect(solve(5, 2, [], [])).toBeNull();
  });

  it('uses each anchored component’s own border mean', () => {
    const result = solve(
      6,
      1,
      [
        [1, 0],
        [4, 0],
      ],
      [
        [0, 0, 100, 120, 30],
        [5, 0, 200, 80, 90],
      ]
    )!;
    expect(result.converged).toBe(true);
    expect([0, 1, 2].map((c) => correctionAt(result, 1, 0, c))).toEqual([50, 70, -20]);
    expect([0, 1, 2].map((c) => correctionAt(result, 4, 0, c))).toEqual([150, 30, 40]);
  });

  it('recognizes a connected region with multiple runs in a row', () => {
    const points: Point[] = [
      [1, 1],
      [3, 1],
      [1, 2],
      [2, 2],
      [3, 2],
    ];
    const border: Array<[number, number, number, number, number]> = [];
    for (let y = 0; y < 4; y += 1) for (let x = 0; x < 5; x += 1) border.push([x, y, 100, 100, 100]);
    const result = solve(5, 4, points, border)!;
    expect(result.converged).toBe(true);
    for (const [x, y] of points) for (let c = 0; c < 3; c += 1) expect(correctionAt(result, x, y, c)).toBe(50);
    expect(correctionAt(result, 2, 1, 0)).toBe(0);
  });

  it('keeps canvas-edge neighbours out while honoring an anchored border on the same component', () => {
    const result = solve(
      3,
      2,
      [
        [0, 0],
        [1, 0],
      ],
      [[2, 0, 100, 90, 80]]
    )!;
    expect(result.converged).toBe(true);
    for (const [x, y] of [
      [0, 0],
      [1, 0],
    ])
      expect([0, 1, 2].map((c) => correctionAt(result, x, y, c))).toEqual([50, 40, 30]);
  });

  it('reports an exhausted work budget for an anchored component even with a neutral island', () => {
    const points: Point[] = [
      [1, 1],
      [2, 1],
      [3, 1],
      [4, 2],
    ];
    const border: Array<[number, number, number, number, number]> = [
      [0, 1, 100, 100, 100],
      [2, 0, 200, 200, 200],
      [3, 0, 30, 30, 30],
    ];
    const limited = solve(5, 3, points, border, [], 1)!;
    const full = solve(5, 3, points, border)!;
    expect(limited.converged).toBe(false);
    expect(full.converged).toBe(true);
    expect(Array.from(limited.data).every(Number.isFinite)).toBe(true);
    expect(correctionAt(limited, 4, 2, 0)).toBe(0);
  });
});
