import { describe, expect, it, vi } from 'vitest';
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

describe('Poisson work budget with several components (PEWORK-1168)', () => {
  const WIDTH = 90;
  const HEIGHT = 40;
  const SIDE = 20;

  type Block = { left: number; top: number; side: number };
  const ANCHORED: Block = { left: 1, top: 1, side: SIDE };
  const SECOND: Block = { left: 30, top: 1, side: SIDE };
  /** Far from the others and ringed by transparent destination, so it has no border. */
  const ISLAND: Block = { left: 57, top: 3, side: 30 };

  /** Solves the given blocks; only `anchored` ones get an opaque, uneven ring around them. */
  const solveBlocks = (anchored: Block[], unanchored: Block[], workBudget: number) => {
    const inBlock = (block: Block, x: number, y: number) =>
      x >= block.left && x < block.left + block.side && y >= block.top && y < block.top + block.side;
    const destination = new Uint8ClampedArray(WIDTH * HEIGHT * 4);
    for (const block of anchored)
      for (let y = block.top - 1; y <= block.top + block.side; y += 1)
        for (let x = block.left - 1; x <= block.left + block.side; x += 1) {
          if (inBlock(block, x, y)) continue;
          // Offsets within the block, so two anchored blocks get the same ring.
          const dx = x - block.left + 1;
          const dy = y - block.top + 1;
          destination.set([(dx * 37 + dy * 11) % 251, (dx * dx) % 241, (dy * 53) % 239, 255], (y * WIDTH + x) * 4);
        }
    const blocks = [...anchored, ...unanchored];
    return solvePoissonCorrection({
      width: WIDTH,
      height: HEIGHT,
      span: {
        left: Math.min(...blocks.map((block) => block.left)),
        top: Math.min(...blocks.map((block) => block.top)),
        right: Math.max(...blocks.map((block) => block.left + block.side - 1)),
        bottom: Math.max(...blocks.map((block) => block.top + block.side - 1)),
      },
      isInside: (x, y) => blocks.some((block) => inBlock(block, x, y)),
      destination,
      guidance: (_x, _y, out) => {
        out[0] = out[1] = out[2] = 50;
        out[3] = 255;
      },
      workBudget,
    })!;
  };

  const pixels = (result: ReturnType<typeof solveBlocks>, block: Block) => {
    const values: number[] = [];
    for (let y = block.top; y < block.top + block.side; y += 1)
      for (let x = block.left; x < block.left + block.side; x += 1)
        for (let c = 0; c < 3; c += 1) values.push(correctionAt(result, x, y, c));
    return values;
  };

  /** The fewest CG iterations with which one anchored block converges on its own. */
  const iterationsAlone = () => {
    for (let iterations = 1; iterations <= 200; iterations += 1)
      if (solveBlocks([ANCHORED], [], SIDE * SIDE * iterations).converged) return iterations;
    throw new Error('the anchored block never converged');
  };

  it('solves an anchored block exactly as if the unanchored island were not there, at the exact budget', () => {
    const budget = SIDE * SIDE * iterationsAlone();
    const alone = solveBlocks([ANCHORED], [], budget);
    const withIsland = solveBlocks([ANCHORED], [ISLAND], budget);

    expect(alone.converged).toBe(true);
    expect(withIsland.converged).toBe(true);
    expect(pixels(withIsland, ANCHORED)).toEqual(pixels(alone, ANCHORED));
    expect(pixels(withIsland, ISLAND).every((value) => value === 0)).toBe(true);
    expect(solveBlocks([ANCHORED], [ISLAND], budget - 1).converged).toBe(false);
  });

  it('shares one budget between anchored blocks instead of giving each all of it', () => {
    const iterations = iterationsAlone();
    const budget = 2 * SIDE * SIDE * iterations;
    const both = solveBlocks([ANCHORED, SECOND], [ISLAND], budget);
    const alone = solveBlocks([ANCHORED], [], SIDE * SIDE * iterations);

    expect(both.converged).toBe(true);
    expect(pixels(both, ANCHORED)).toEqual(pixels(alone, ANCHORED));
    expect(pixels(both, SECOND)).toEqual(pixels(alone, ANCHORED));
    expect(solveBlocks([ANCHORED, SECOND], [ISLAND], budget - 1).converged).toBe(false);
  });
});

// The solve consumes its right-hand side as the residual (PEWORK-2122): only gathering an island's own copy allocates.
describe('Poisson right-hand side copies', () => {
  const border: Array<[number, number, number, number, number]> = [
    [0, 0, 100, 120, 30],
    [4, 0, 60, 90, 200],
  ];

  it.each([
    [
      'a connected region',
      [
        [1, 0],
        [2, 0],
        [3, 0],
      ] as Point[],
      0,
    ],
    [
      'two anchored islands',
      [
        [1, 0],
        [3, 0],
      ] as Point[],
      6,
    ],
  ])('copies per island and channel only what it gathers for %s', (_, points, gathered) => {
    const from = vi.spyOn(Float64Array, 'from');
    try {
      const result = solve(5, 1, points, border)!;

      expect(result.converged).toBe(true);
      expect(correctionAt(result, 1, 0, 0)).not.toBe(0);
      expect(from).toHaveBeenCalledTimes(gathered);
    } finally {
      from.mockRestore();
    }
  });
});

// One scratch plane serves the matrix product and the preconditioned residual (PEWORK-2316).
describe('Poisson solver planes', () => {
  const border: Array<[number, number, number, number, number]> = [
    [0, 0, 100, 120, 30],
    [4, 0, 60, 90, 200],
  ];
  const times = (count: number, length: number) => new Array<number>(count).fill(length);

  it.each([
    // Three right-hand sides, then x, p and the scratch plane for each channel.
    [
      'a connected region',
      [
        [1, 0],
        [2, 0],
        [3, 0],
      ] as Point[],
      times(3 + 3 * 3, 3),
    ],
    // Each island also gathers its own three right-hand sides.
    [
      'two anchored islands',
      [
        [1, 0],
        [3, 0],
      ] as Point[],
      [...times(3, 2), ...times(2 * (3 + 3 * 3), 1)],
    ],
  ])('allocates no more float64 planes than it names for %s', (_, points, lengths) => {
    const made: number[] = [];
    vi.stubGlobal(
      'Float64Array',
      class extends Float64Array {
        constructor(length: number) {
          super(length);
          made.push(length);
        }
      }
    );
    try {
      expect(solve(5, 1, points, border)!.converged).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(made).toEqual(lengths);
  });
});
