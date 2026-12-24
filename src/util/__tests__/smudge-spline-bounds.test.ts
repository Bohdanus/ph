import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  SMUDGE_MAX_DABS,
  emitStrokeDabs,
  emitStrokeDabsChecked,
  type CheckedDabWalk,
  type Dab,
  type StrokePoint,
} from '../smudge-spline.ts';

// PEWORK-328. `emitStrokeDabs` documents `maxDabs` as a HARD bound, but it only widens the step from the straight
// control-polygon length. The real arc is longer on a curve and the final endpoint dab is appended after the walk, so
// the list can exceed it; and an overflowing coordinate can make the walk non-terminating (a non-finite option cannot:
// the historical walk replaces it with a default, see 'a non-finite option never stalls the historical walk').
// `emitStrokeDabsChecked` is the bounded entry point: it returns exactly what `emitStrokeDabs` returns whenever that
// fits the cap, and a typed `unsupported` result (never a truncated stroke) otherwise. `emitStrokeDabs` is unchanged;
// the golden hashes below were taken from the pre-change module and pin that.

afterEach(() => vi.restoreAllMocks());

const hash = (dabs: readonly Dab[]) => createHash('sha256').update(JSON.stringify(dabs)).digest('hex').slice(0, 16);

const RECTANGLE: StrokePoint[] = [
  { x: 0, y: 0 },
  { x: 100, y: 0 },
  { x: 100, y: 100 },
  { x: 0, y: 100 },
];

const dabsOf = (r: CheckedDabWalk): Dab[] => {
  if (r.kind !== 'dabs') throw new Error(`expected dabs, got ${r.reason}: ${r.detail}`);
  return r.dabs;
};
const reasonOf = (r: CheckedDabWalk) => (r.kind === 'unsupported' ? r.reason : 'dabs');

describe('the historical walk is unchanged (golden hashes from the pre-change module)', () => {
  const corpus: Record<string, { pts: StrokePoint[]; o: Parameters<typeof emitStrokeDabs>[1]; hash: string }> = {
    line: {
      pts: [
        { x: 0, y: 0 },
        { x: 200, y: 0 },
      ],
      o: { diameter: 20 },
      hash: 'adffeec1dda405cd',
    },
    curve: {
      pts: [
        { x: 0, y: 0 },
        { x: 40, y: 30 },
        { x: 90, y: 10 },
        { x: 150, y: 60 },
        { x: 210, y: 20 },
      ],
      o: { diameter: 12, spacing: 0.1 },
      hash: '7cfd60fd73da0b46',
    },
    tight: {
      pts: [
        { x: 0, y: 0 },
        { x: 3, y: 2 },
        { x: 1, y: 5 },
        { x: 6, y: 6 },
      ],
      o: { diameter: 2, minStep: 0.75 },
      hash: 'ed10540265f5772e',
    },
    capped: { pts: RECTANGLE, o: { diameter: 10, maxDabs: 8 }, hash: '43592f3874fca026' },
    dirty: {
      pts: [
        { x: 0, y: 0 },
        { x: Number.NaN, y: 4 },
        { x: 0, y: 0 },
        { x: 30, y: 5 },
      ],
      o: { diameter: Number.NaN, spacing: -1 },
      hash: '1116c34f1f0f4b54',
    },
  };
  it.each(Object.entries(corpus))('%s', (_name, c) => {
    expect(hash(emitStrokeDabs(c.pts, c.o))).toBe(c.hash);
  });
});

describe('emitStrokeDabs stays the unchecked walk', () => {
  it('geometry that overflows is not a refusal: the historical walk returns its one-dab list, never a failure name', () => {
    // The checked walk answers 'nonfinite-geometry' for exactly this path (see 'the in-walk bounds'). Routing the
    // historical function through the strict walk would hand that string to a caller typed to receive a Dab[].
    const result = emitStrokeDabs(
      [
        { x: 1e308, y: 0 },
        { x: -0.5e308, y: 0 },
      ],
      { diameter: 10, maxDabs: 100 }
    );
    expect(result).toEqual([{ x: 1e308, y: 0, step: 0 }]);
  });

  it('a non-finite option never stalls the historical walk: it is replaced by a default or only changes the widening', () => {
    const line: StrokePoint[] = [
      { x: 0, y: 0 },
      { x: 600, y: 0 },
    ];
    const expectedLength = emitStrokeDabs(line, { diameter: 10 }).length; // 4% of 10 px = 0.5 px, the minimum step
    expect(expectedLength).toBe(1201);
    for (const options of [
      { diameter: Number.NaN },
      { diameter: Number.POSITIVE_INFINITY },
      { diameter: 10, spacing: Number.NaN },
      { diameter: 10, spacing: Number.POSITIVE_INFINITY },
      { diameter: 10, minStep: Number.NaN },
      { diameter: 10, minStep: Number.POSITIVE_INFINITY },
      { diameter: 10, maxDabs: Number.POSITIVE_INFINITY }, // disables the widening only
    ]) {
      expect(emitStrokeDabs(line, options), JSON.stringify(options)).toHaveLength(expectedLength);
    }
    // A NaN maxDabs poisons the step, so no interior dab is placed: a two-dab stroke. The checked walk refuses it.
    expect(emitStrokeDabs(line, { diameter: 10, maxDabs: Number.NaN })).toHaveLength(2);
    expect(reasonOf(emitStrokeDabsChecked(line, { diameter: 10, maxDabs: Number.NaN }))).toBe('invalid-options');
  });
});

describe('the reproduced cap violation', () => {
  it('a rectangle path with maxDabs 8 makes the historical walk emit 9: the endpoint dab is appended past the cap', () => {
    expect(emitStrokeDabs(RECTANGLE, { diameter: 10, maxDabs: 8 })).toHaveLength(9);
  });

  it('the checked walk refuses that same input instead of returning 9 or cutting it to 8', () => {
    const r = emitStrokeDabsChecked(RECTANGLE, { diameter: 10, maxDabs: 8 });
    expect(r.kind).toBe('unsupported');
    expect(reasonOf(r)).toBe('dab-cap-exceeded');
    expect(r).not.toHaveProperty('dabs');
  });

  // With a generous cap the step is set by the brush (4 px), not widened by the cap, so the list length is fixed.
  const BRUSH = { diameter: 100 };

  it('with a cap the walk fits, the checked result is exactly the historical list', () => {
    const historical = emitStrokeDabs(RECTANGLE, { ...BRUSH, maxDabs: 1000 });
    expect(historical.length).toBeGreaterThan(70);
    expect(dabsOf(emitStrokeDabsChecked(RECTANGLE, { ...BRUSH, maxDabs: 1000 }))).toEqual(historical);
  });

  it('the cap is exact: a list of N dabs is accepted at maxDabs N and refused at maxDabs N - 1', () => {
    const n = emitStrokeDabs(RECTANGLE, { ...BRUSH, maxDabs: 1000 }).length;
    expect(dabsOf(emitStrokeDabsChecked(RECTANGLE, { ...BRUSH, maxDabs: n }))).toHaveLength(n);
    expect(reasonOf(emitStrokeDabsChecked(RECTANGLE, { ...BRUSH, maxDabs: n - 1 }))).toBe('dab-cap-exceeded');
  });

  it('the historical walk overshoots its cap by the endpoint dab at every small cap tried', () => {
    for (const cap of [3, 5, 8, 13, 21, 34, 55]) {
      expect(emitStrokeDabs(RECTANGLE, { diameter: 10, maxDabs: cap }).length).toBeGreaterThan(cap);
      expect(reasonOf(emitStrokeDabsChecked(RECTANGLE, { diameter: 10, maxDabs: cap }))).toBe('dab-cap-exceeded');
    }
  });
});

describe('ordinary strokes: identical to the historical walk, endpoints and residuals included', () => {
  const cases: [string, StrokePoint[], { diameter: number; spacing?: number; minStep?: number }][] = [
    [
      'a straight line',
      [
        { x: 0, y: 0 },
        { x: 200, y: 0 },
      ],
      { diameter: 20 },
    ],
    [
      'a curve',
      [
        { x: 0, y: 0 },
        { x: 40, y: 30 },
        { x: 90, y: 10 },
        { x: 150, y: 60 },
        { x: 210, y: 20 },
      ],
      { diameter: 12, spacing: 0.1 },
    ],
    [
      'a tight scribble',
      [
        { x: 0, y: 0 },
        { x: 3, y: 2 },
        { x: 1, y: 5 },
        { x: 6, y: 6 },
      ],
      { diameter: 2, minStep: 0.75 },
    ],
  ];
  it.each(cases)('%s', (_name, pts, o) => {
    const checked = dabsOf(emitStrokeDabsChecked(pts, o));
    expect(checked).toEqual(emitStrokeDabs(pts, o));
    expect(checked.length).toBeLessThanOrEqual(SMUDGE_MAX_DABS);
    // The first dab is the first point, the last dab is the last point, and every step after the first is positive.
    expect(checked[0]).toMatchObject({ x: pts[0]!.x, y: pts[0]!.y, step: 0 });
    expect(checked[checked.length - 1]).toMatchObject({ x: pts[pts.length - 1]!.x, y: pts[pts.length - 1]!.y });
    for (const d of checked.slice(1)) expect(d.step).toBeGreaterThan(0);
  });

  it.each([0, -5, 0.5, 1])('a diameter of %s is clamped to 1 exactly as the historical walk clamps it', (diameter) => {
    // Spacing 2 makes the step diameter * 2: unclamped, a diameter under 1 would walk at 0.5 to 2 px instead of 2 px.
    const line: StrokePoint[] = [
      { x: 0, y: 0 },
      { x: 50, y: 0 },
    ];
    const options = { diameter, spacing: 2 };
    const historical = emitStrokeDabs(line, options);
    expect(historical).toHaveLength(26);
    expect(dabsOf(emitStrokeDabsChecked(line, options))).toEqual(historical);
  });

  it('empty and single-point paths are supported and match', () => {
    expect(dabsOf(emitStrokeDabsChecked([], { diameter: 10 }))).toEqual([]);
    expect(dabsOf(emitStrokeDabsChecked([{ x: 4, y: 5 }], { diameter: 10 }))).toEqual([{ x: 4, y: 5, step: 0 }]);
    expect(
      dabsOf(
        emitStrokeDabsChecked(
          [
            { x: 4, y: 5 },
            { x: 4, y: 5 },
          ],
          { diameter: 10 }
        )
      )
    ).toEqual([{ x: 4, y: 5, step: 0 }]);
  });

  it('non-finite sample points are dropped as before', () => {
    const pts = [
      { x: 0, y: 0 },
      { x: Number.NaN, y: 4 },
      { x: 30, y: 5 },
    ];
    expect(dabsOf(emitStrokeDabsChecked(pts, { diameter: 10 }))).toEqual(emitStrokeDabs(pts, { diameter: 10 }));
  });
});

describe('invalid options are refused, not replaced by a default', () => {
  const line: StrokePoint[] = [
    { x: 0, y: 0 },
    { x: 50, y: 0 },
  ];
  it.each([
    ['NaN maxDabs', { diameter: 10, maxDabs: Number.NaN }],
    ['Infinity maxDabs', { diameter: 10, maxDabs: Number.POSITIVE_INFINITY }],
    ['maxDabs 1', { diameter: 10, maxDabs: 1 }],
    ['maxDabs above the global ceiling', { diameter: 10, maxDabs: SMUDGE_MAX_DABS + 1 }],
    ['an absurd maxDabs', { diameter: 10, maxDabs: 1e15 }],
    ['negative maxDabs', { diameter: 10, maxDabs: -5 }],
    ['NaN diameter', { diameter: Number.NaN }],
    ['Infinity diameter', { diameter: Number.POSITIVE_INFINITY }],
    ['zero spacing', { diameter: 10, spacing: 0 }],
    ['negative spacing', { diameter: 10, spacing: -0.1 }],
    ['NaN spacing', { diameter: 10, spacing: Number.NaN }],
    ['zero minStep', { diameter: 10, minStep: 0 }],
    ['Infinity minStep', { diameter: 10, minStep: Number.POSITIVE_INFINITY }],
  ])('%s', (_name, options) => {
    expect(reasonOf(emitStrokeDabsChecked(line, options))).toBe('invalid-options');
  });

  it('a validation failure is reported even for a path that would otherwise be empty', () => {
    expect(reasonOf(emitStrokeDabsChecked([], { diameter: 10, maxDabs: Number.NaN }))).toBe('invalid-options');
  });

  it('absent optional options use the historical defaults', () => {
    expect(dabsOf(emitStrokeDabsChecked(line, { diameter: 10 }))).toEqual(emitStrokeDabs(line, { diameter: 10 }));
  });

  it('a fractional maxDabs is floored the way the historical walk floors it', () => {
    const a = emitStrokeDabsChecked(line, { diameter: 10, maxDabs: 40.9 });
    expect(dabsOf(a).length).toBeLessThanOrEqual(40);
  });
});

describe('the cap holds for nearly straight paths, where the final dab lands within a hair of the endpoint', () => {
  // A slight bend makes the true arc a hair longer than the control polygon, so the walk can reach cap + 1 dabs
  // before the endpoint logic runs: the in-walk bound, not the endpoint bound, has to stop it.
  it.each([2, 3, 4, 5, 8, 13, 21, 34])('maxDabs %i', (maxDabs) => {
    const pts: StrokePoint[] = [
      { x: 0, y: 0 },
      { x: 50, y: 1.5 },
      { x: 100, y: 0 },
    ];
    const historical = emitStrokeDabs(pts, { diameter: 10, maxDabs });
    const checked = emitStrokeDabsChecked(pts, { diameter: 10, maxDabs });
    if (checked.kind === 'dabs') {
      expect(checked.dabs.length).toBeLessThanOrEqual(maxDabs);
      expect(checked.dabs).toEqual(historical);
    } else {
      expect(historical.length).toBeGreaterThan(maxDabs);
    }
  });
});

describe('the in-walk bounds', () => {
  it('a list that reaches exactly the cap with no endpoint dab is accepted, and one more dab is refused', () => {
    // Found by review: no appended endpoint, so only the in-walk bound can stop a cap + 1 list here.
    const pts: StrokePoint[] = [
      { x: 33.14, y: 74.6 },
      { x: 96.49, y: 97.43 },
      { x: 86.92, y: 126.25 },
      { x: 44.7, y: 111.48 },
    ];
    const options = { diameter: 25.28, spacing: 0.0535, maxDabs: 40 };
    const historical = emitStrokeDabs(pts, options);
    const checked = emitStrokeDabsChecked(pts, options);
    if (historical.length <= 40) expect(dabsOf(checked)).toEqual(historical);
    else expect(reasonOf(checked)).toBe('dab-cap-exceeded');
    for (const cap of [historical.length - 1, historical.length, historical.length + 1]) {
      if (cap < 2 || cap > SMUDGE_MAX_DABS) continue;
      const result = emitStrokeDabsChecked(pts, { ...options, maxDabs: cap });
      if (result.kind === 'dabs') expect(result.dabs.length).toBeLessThanOrEqual(cap);
    }
  });

  it('a phantom end point that overflows is refused in the walk, though every control distance is finite', () => {
    // 2 * first - second overflows to -Infinity while the polygon length (1.5e308) is still finite.
    const r = emitStrokeDabsChecked(
      [
        { x: 1e308, y: 0 },
        { x: -0.5e308, y: 0 },
      ],
      { diameter: 10, maxDabs: 100 }
    );
    expect(reasonOf(r)).toBe('nonfinite-geometry');
  });
});

describe('huge coordinates: bounded work, a typed refusal, never a hang', () => {
  it.each([
    [
      'segment length overflows to Infinity',
      [
        { x: -1e308, y: 0 },
        { x: 1e308, y: 0 },
      ],
    ],
    [
      'two huge opposite points on both axes',
      [
        { x: -1.7e308, y: -1.7e308 },
        { x: 1.7e308, y: 1.7e308 },
      ],
    ],
    [
      'a huge point after ordinary ones',
      [
        { x: 0, y: 0 },
        { x: 10, y: 10 },
        { x: 1.7e308, y: -1.7e308 },
      ],
    ],
  ])('%s', (_name, pts) => {
    // The historical walk cannot be run here: with an infinite step it never leaves its inner loop. Count the
    // arithmetic the checked walk does instead, and fail the test (not the runner) if it ever does a lot.
    const hypot = vi.spyOn(Math, 'hypot');
    const started = Date.now();
    const r = emitStrokeDabsChecked(pts, { diameter: 10, maxDabs: 100 });
    expect(reasonOf(r)).toBe('nonfinite-geometry');
    expect(hypot.mock.calls.length).toBeLessThan(2000);
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it('a path whose every point is finite but whose total length overflows is refused as non-finite BEFORE the walk, not as a cap overflow', () => {
    // Four points at 0.6e308: no phantom end point overflows, so the in-walk finite checks do not fire first. Only the
    // pre-walk check on the estimated length turns this into 'nonfinite-geometry'; without it the walk would be
    // entered with an infinite step.
    const r = emitStrokeDabsChecked(
      [
        { x: 0, y: 0 },
        { x: 0.6e308, y: 0 },
        { x: 0.6e308, y: 0.6e308 },
        { x: 0, y: 0.6e308 },
      ],
      { diameter: 10, maxDabs: 100 }
    );
    expect(reasonOf(r)).toBe('nonfinite-geometry');
  });

  it('large but finite coordinates stay supported with a widened step, and respect the cap', () => {
    const r = emitStrokeDabsChecked(
      [
        { x: 0, y: 0 },
        { x: 1e7, y: 0 },
      ],
      { diameter: 10, maxDabs: 50 }
    );
    expect(dabsOf(r).length).toBeLessThanOrEqual(50);
  });
});

describe('against the historical walk as an oracle, over many seeded random strokes', () => {
  const rng = (seed: number) => () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };

  it('checked == historical whenever it fits; unsupported exactly when the historical list is over the cap', () => {
    const next = rng(328);
    let supported = 0;
    let refused = 0;
    for (let i = 0; i < 300; i += 1) {
      const count = 2 + Math.floor(next() * 6);
      const pts: StrokePoint[] = Array.from({ length: count }, () => ({ x: next() * 200, y: next() * 200 }));
      const options = { diameter: 4 + next() * 30, spacing: 0.02 + next() * 0.3, maxDabs: 2 + Math.floor(next() * 40) };
      const historical = emitStrokeDabs(pts, options);
      const checked = emitStrokeDabsChecked(pts, options);
      if (historical.length <= options.maxDabs) {
        expect(dabsOf(checked)).toEqual(historical);
        supported += 1;
      } else {
        expect(reasonOf(checked)).toBe('dab-cap-exceeded');
        refused += 1;
      }
      if (checked.kind === 'dabs') expect(checked.dabs.length).toBeLessThanOrEqual(options.maxDabs);
    }
    // The corpus must exercise both outcomes or the oracle proves nothing.
    expect(supported).toBeGreaterThan(30);
    expect(refused).toBeGreaterThan(30);
  });
});
