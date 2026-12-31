import { describe, expect, it } from 'vitest';
import {
  createVectorPath,
  deserializeVectorPath,
  parseVectorPath,
  polygonSubpath,
  rasterizeVectorPath,
  serializeVectorPath,
  type PixelRect,
} from '../vector-path.ts';

// All rectangle boundaries are in integer quarter-pixel units. Each of the 16
// quarter-cells in a pixel is wholly inside or outside every rectangle, so the
// count is exact area, not an approximation by sampling arbitrary curves.
type Rect = readonly [left: number, top: number, right: number, bottom: number];
type Operation = 'union' | 'subtract' | 'intersect' | 'xor';
type Step = { op: Operation; outer: Rect; holes?: readonly Rect[] };
type Fixture = {
  name: string;
  bounds: PixelRect;
  steps: readonly Step[];
  prefixAreas: readonly number[];
  coverageUnits: readonly (readonly number[])[];
};

const inside = (rect: Rect, x: number, y: number) => x >= rect[0] && x < rect[2] && y >= rect[1] && y < rect[3];

const componentContains = (step: Step, x: number, y: number) =>
  inside(step.outer, x, y) && !step.holes?.some((hole) => inside(hole, x, y));

function applyOperation(previous: boolean, component: boolean, op: Operation): boolean {
  switch (op) {
    case 'union':
      return previous || component;
    case 'subtract':
      return previous && !component;
    case 'intersect':
      return previous && component;
    case 'xor':
      return previous !== component;
  }
}

// Test-only reference for the small rectilinear corpus, not a path engine.
// Apply each operation to geometry before measuring pixel coverage.
function measure(bounds: PixelRect, steps: readonly Step[]) {
  return Array.from({ length: bounds.height }, (_row, row) =>
    Array.from({ length: bounds.width }, (_column, column) => {
      let area = 0;
      for (let dy = 0; dy < 4; dy++) {
        for (let dx = 0; dx < 4; dx++) {
          const x = (bounds.x + column) * 4 + dx;
          const y = (bounds.y + row) * 4 + dy;
          const filled = steps.reduce(
            (previous, step) => applyOperation(previous, componentContains(step, x, y), step.op),
            false
          );
          area += Number(filled);
        }
      }
      return area;
    })
  );
}

const rows = (...pattern: string[]) => pattern.map((row) => [...row].map((cell) => (cell === '#' ? 16 : 0)));
const square = { x: 0, y: 0, width: 6, height: 6 };
const onePixel = { x: 0, y: 0, width: 1, height: 1 };
const a: Rect = [0, 0, 16, 16];
const b: Rect = [8, 8, 24, 24];
const c: Rect = [12, 0, 20, 16];
const left: Rect = [0, 0, 3, 4];
const right: Rect = [1, 0, 4, 4];
const start = (outer: Rect): Step => ({ op: 'union', outer });

const fixtures: Fixture[] = [
  {
    name: 'two overlapping components: union',
    bounds: square,
    steps: [start(a), { op: 'union', outer: b }],
    prefixAreas: [16, 28],
    coverageUnits: rows('####..', '####..', '######', '######', '..####', '..####'),
  },
  {
    name: 'two overlapping components: subtraction',
    bounds: square,
    steps: [start(a), { op: 'subtract', outer: b }],
    prefixAreas: [16, 12],
    coverageUnits: rows('####..', '####..', '##....', '##....', '......', '......'),
  },
  {
    name: 'two overlapping components: intersection',
    bounds: square,
    steps: [start(a), { op: 'intersect', outer: b }],
    prefixAreas: [16, 4],
    coverageUnits: rows('......', '......', '..##..', '..##..', '......', '......'),
  },
  {
    name: 'two overlapping components: exclusion',
    bounds: square,
    steps: [start(a), { op: 'xor', outer: b }],
    prefixAreas: [16, 24],
    coverageUnits: rows('####..', '####..', '##..##', '##..##', '..####', '..####'),
  },
  {
    name: 'union then subtraction',
    bounds: square,
    steps: [start(a), { op: 'union', outer: b }, { op: 'subtract', outer: c }],
    prefixAreas: [16, 28, 22],
    coverageUnits: rows('###...', '###...', '###..#', '###..#', '..####', '..####'),
  },
  {
    name: 'subtraction then union restores the overlapping area',
    bounds: square,
    steps: [start(a), { op: 'subtract', outer: c }, { op: 'union', outer: b }],
    prefixAreas: [16, 12, 26],
    coverageUnits: rows('###...', '###...', '######', '######', '..####', '..####'),
  },
  {
    name: 'hole with a nested one-pixel island',
    bounds: { x: 0, y: 0, width: 4, height: 4 },
    steps: [{ op: 'union', outer: a, holes: [[4, 4, 12, 12]] }, start([6, 6, 10, 10])],
    prefixAreas: [12, 13],
    coverageUnits: [
      [16, 16, 16, 16],
      [16, 4, 4, 16],
      [16, 4, 4, 16],
      [16, 16, 16, 16],
    ],
  },
  {
    name: 'coincident components exclude to empty',
    bounds: square,
    steps: [start(a), { op: 'xor', outer: a }],
    prefixAreas: [16, 0],
    coverageUnits: rows('......', '......', '......', '......', '......', '......'),
  },
  {
    name: 'edge contact without positive-area overlap',
    bounds: square,
    steps: [start(a), { op: 'intersect', outer: [16, 0, 24, 16] }],
    prefixAreas: [16, 0],
    coverageUnits: rows('......', '......', '......', '......', '......', '......'),
  },
  {
    name: 'fractional union with equal input coverage',
    bounds: onePixel,
    steps: [start(left), { op: 'union', outer: right }],
    prefixAreas: [0.75, 1],
    coverageUnits: [[16]],
  },
  {
    name: 'fractional intersection with equal input coverage',
    bounds: onePixel,
    steps: [start(left), { op: 'intersect', outer: right }],
    prefixAreas: [0.75, 0.5],
    coverageUnits: [[8]],
  },
  {
    name: 'fractional subtraction with equal input coverage',
    bounds: onePixel,
    steps: [start(left), { op: 'subtract', outer: right }],
    prefixAreas: [0.75, 0.25],
    coverageUnits: [[4]],
  },
  {
    name: 'fractional exclusion with equal input coverage',
    bounds: onePixel,
    steps: [start(left), { op: 'xor', outer: right }],
    prefixAreas: [0.75, 0.5],
    coverageUnits: [[8]],
  },
  {
    name: 'fractional coincident exclusion with the same input coverages',
    bounds: onePixel,
    steps: [start(left), { op: 'xor', outer: left }],
    prefixAreas: [0.75, 0],
    coverageUnits: [[0]],
  },
  {
    name: 'fractional subtraction across a negative document origin',
    bounds: { x: -1, y: 0, width: 2, height: 1 },
    steps: [start([-3, 0, 3, 4]), { op: 'subtract', outer: [-1, 0, 1, 4] }],
    prefixAreas: [1.5, 1],
    coverageUnits: [[8, 8]],
  },
];

const rectPath = ([x0, y0, x1, y1]: Rect) =>
  polygonSubpath([
    { x: x0 / 4, y: y0 / 4 },
    { x: x1 / 4, y: y0 / 4 },
    { x: x1 / 4, y: y1 / 4 },
    { x: x0 / 4, y: y1 / 4 },
  ]);

describe('ordered component geometry reference (PEWORK-1327)', () => {
  it.each(fixtures)('$name', ({ bounds, steps, prefixAreas, coverageUnits }) => {
    expect(steps[0]?.op).toBe('union');
    const before = JSON.stringify(steps);
    expect(measure(bounds, steps)).toEqual(coverageUnits);
    const areas = steps.map(
      (_, i) =>
        measure(bounds, steps.slice(0, i + 1))
          .flat()
          .reduce((sum, n) => sum + n, 0) / 16
    );
    expect(areas).toEqual(prefixAreas);
    expect(JSON.stringify(steps)).toBe(before);
  });

  it('distinguishes identical per-component coverage from identical geometry', () => {
    expect(measure(onePixel, [start(left)])).toEqual([[12]]);
    expect(measure(onePixel, [start(right)])).toEqual([[12]]);
    expect(measure(onePixel, [start(left), { op: 'xor', outer: right }])).toEqual([[8]]);
    expect(measure(onePixel, [start(left), { op: 'xor', outer: left }])).toEqual([[0]]);
  });
});

describe('unchanged v1 fill rule controls', () => {
  it('preserves global nonzero and evenodd coverage, independent of subpath order', () => {
    const paths = [rectPath(a), rectPath(b)];
    const expected = [
      ['nonzero', rows('####..', '####..', '######', '######', '..####', '..####')],
      ['evenodd', rows('####..', '####..', '##..##', '##..##', '..####', '..####')],
    ] as const;
    for (const [rule, coverage] of expected) {
      for (const order of [paths, [...paths].reverse()]) {
        const path = createVectorPath(order, rule);
        const raster = rasterizeVectorPath(path, square);
        expect(Array.from(raster.data, (alpha) => alpha * 16)).toEqual(coverage.flat());
      }
    }
  });

  it('does not imply subtraction merely by reversing a disjoint/protruding subpath winding', () => {
    const front = rectPath(b);
    front.anchors.reverse();
    const raster = rasterizeVectorPath(createVectorPath([rectPath(a), front], 'nonzero'), square);
    // Opposite winding cancels the overlap but still fills B's area outside A.
    expect(Array.from(raster.data, (alpha) => alpha * 16)).toEqual(
      rows('####..', '####..', '##..##', '##..##', '..####', '..####').flat()
    );
  });

  it('preserves an open work path while the fill interprets it as implicitly closed', () => {
    const points = [
      { x: 0, y: 0 },
      { x: 2, y: 0 },
      { x: 0, y: 2 },
    ];
    const path = createVectorPath([polygonSubpath(points, false)]);
    const before = serializeVectorPath(path);
    const bounds = { x: 0, y: 0, width: 2, height: 2 };
    const open = rasterizeVectorPath(path, bounds);
    const closed = rasterizeVectorPath(createVectorPath([polygonSubpath(points, true)]), bounds);
    expect(Array.from(open.data)).toEqual([1, 0.5, 0.5, 0]);
    expect(open.data).toEqual(closed.data);
    expect(serializeVectorPath(path)).toBe(before);
    expect(deserializeVectorPath(before)?.subpaths[0]?.closed).toBe(false);
  });

  it('does not persist ordered operation metadata in the v1 model', () => {
    const path = createVectorPath([rectPath(a), rectPath(b)]);
    const extended = { ...path, subpaths: [path.subpaths[0], { ...path.subpaths[1], op: 'subtract' }] };
    expect(parseVectorPath(extended)).toEqual(path);
  });
});
