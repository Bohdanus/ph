/**
 * PEWORK-1393, beyond wide-angle-correction.test.ts: the work limits on the side that the module's own tests leave open (the longest
 * height, the exact area limit of the renderer, the refusal before any buffer is made), the exact poll granularity of the renderer
 * (one poll before the buffer, one before every row, one after the last), what an abort throws and what it does not carry, and that
 * the solver ends within a counted number of evaluations on duplicate, collinear, equal, conflicting and huge points.
 *
 * The renderer's output buffer is replaced by an empty one while a call is measured, so a request at the 25,000,000 pixel limit
 * costs nothing: what is asserted is the length the module asked for.
 */
import { describe, expect, it } from 'vitest';

import { OperationAbortedError } from '../fft2d.ts';
import {
  MAX_WIDE_ANGLE_CONSTRAINTS,
  MAX_WIDE_ANGLE_ITERATIONS,
  MAX_WIDE_ANGLE_POINTS_PER_CONSTRAINT,
  MAX_WIDE_ANGLE_SIDE,
  renderWideAngleCorrected,
  solveWideAngleCorrection,
  type LineConstraint,
} from '../wide-angle-correction.ts';

const image = (width: number, height: number, data: Uint8ClampedArray): ImageData =>
  ({ data, width, height, colorSpace: 'srgb' }) as ImageData;
const flat = (width: number, height: number): ImageData =>
  image(width, height, new Uint8ClampedArray(width * height * 4).fill(255));
const noData = (width: number, height: number): ImageData => image(width, height, new Uint8ClampedArray(0));

/** Runs `run` with every Uint8ClampedArray the module makes recorded by requested length and made empty. */
function withEmptyBuffers<T>(run: () => T): { value: T | undefined; error: unknown; requested: number[] } {
  const Original = globalThis.Uint8ClampedArray;
  const requested: number[] = [];
  class Empty extends Original {
    constructor(length: number) {
      super(0);
      requested.push(length);
    }
  }
  globalThis.Uint8ClampedArray = Empty as unknown as typeof Uint8ClampedArray;
  try {
    return { value: run(), error: undefined, requested };
  } catch (error) {
    return { value: undefined, error, requested };
  } finally {
    globalThis.Uint8ClampedArray = Original;
  }
}

/** A signal that reads false `reads` times and true from then on, counting every read. */
function flipAfter(reads: number) {
  let count = 0;
  return {
    get aborted() {
      count++;
      return count > reads;
    },
    reads: () => count,
  } as AbortSignal & { reads: () => number };
}

const line = (n: number): LineConstraint => ({
  kind: 'horizontal',
  points: Array.from({ length: n }, (_, k) => ({ x: 10 + k * 0.01, y: 5 + (k % 2) * 0.001 })),
});

describe('image size limits, at the limit and one over (PEWORK-1393)', () => {
  const params = { k1: 0.2, blend: 0.3 };

  it.each([
    ['the longest width', 30000, 1],
    ['the longest height', 1, 30000],
    ['one row under the area limit', 5000, 4999],
    ['exactly the area limit', 5000, 5000],
    ['exactly the area limit, wide', 6250, 4000],
    ['the longest side at the area limit', 30000, 833],
  ])(
    'renders %s (%s x %s): the request reaches the first row after asking for one buffer of the right size',
    (_, width, height) => {
      // the signal answers false before the buffer and true at the first row, so an accepted request ends there
      const source = noData(width, height);
      const { error, requested } = withEmptyBuffers(() =>
        renderWideAngleCorrected(source, params, {}, { signal: flipAfter(1) })
      );
      expect(error).toBeInstanceOf(OperationAbortedError);
      expect(requested).toEqual([width * height * 4]);
    }
  );

  it.each([
    ['one over the longest width', 30001, 1, /image side 30001 exceeds 30000/],
    ['one over the longest height', 1, 30001, /image side 30001 exceeds 30000/],
    ['a side far over the limit', 25_000_001, 1, /image side 25000001 exceeds 30000/],
    ['one row over the area limit', 5000, 5001, /25005000 pixels exceeds 25000000/],
    ['one column over the area limit, wide', 6251, 4000, /25004000 pixels exceeds 25000000/],
    ['the longest side over the area limit', 30000, 834, /25020000 pixels exceeds 25000000/],
  ])('refuses %s (%s x %s) before it asks for any buffer', (_, width, height, message) => {
    const source = noData(width, height);
    const { error, requested } = withEmptyBuffers(() => renderWideAngleCorrected(source, params));
    expect(error).toBeInstanceOf(RangeError);
    expect((error as Error).message).toMatch(message);
    expect(requested).toEqual([]);
  });

  it('solves at the longest side in both directions, refuses one more, and has no area limit of its own', () => {
    const constraint = line(4);
    const solve = (width: number, height: number) =>
      solveWideAngleCorrection({ width, height }, [constraint], { maxIterations: 0 });
    expect(solve(MAX_WIDE_ANGLE_SIDE, MAX_WIDE_ANGLE_SIDE).ok).toBe(true);
    expect(solve(MAX_WIDE_ANGLE_SIDE, 1).ok).toBe(true);
    expect(solve(1, MAX_WIDE_ANGLE_SIDE).ok).toBe(true);
    expect(() => solve(MAX_WIDE_ANGLE_SIDE + 1, 1)).toThrow(/image side 30001 exceeds 30000/);
    expect(() => solve(1, MAX_WIDE_ANGLE_SIDE + 1)).toThrow(/image side 30001 exceeds 30000/);
  });
});

describe('a refused solve has not walked the input (PEWORK-1393)', () => {
  const geometry = { width: 400, height: 300 };

  it('reads no constraint of a list one over the limit, however long it is', () => {
    let elementReads = 0;
    const shared = line(2);
    const list = new Proxy(
      Array.from({ length: 1_000_000 }, () => shared),
      {
        get(target, key, receiver) {
          if (typeof key === 'string' && /^\d+$/.test(key)) elementReads++;
          return Reflect.get(target, key, receiver) as unknown;
        },
      }
    );
    expect(() => solveWideAngleCorrection(geometry, list)).toThrow(/1000000 constraints, more than 256/);
    expect(elementReads).toBe(0);
    expect(() =>
      solveWideAngleCorrection(
        geometry,
        Array.from({ length: MAX_WIDE_ANGLE_CONSTRAINTS + 1 }, () => line(2))
      )
    ).toThrow(/257 constraints/);
  });

  it('does not walk the points of a constraint whose length is over the limit', () => {
    const walked: string[] = [];
    const points = new Proxy([] as { x: number; y: number }[], {
      get(_, key) {
        if (key === 'length') return 1e9;
        walked.push(String(key));
        throw new Error('walked');
      },
    });
    expect(() => solveWideAngleCorrection(geometry, [{ kind: 'horizontal', points }])).toThrow(
      /1000000000 points on one constraint/
    );
    expect(walked).toEqual([]);
  });

  it('never copies more points than one constraint may have, even when the total is over the limit', () => {
    const lengths: number[] = [];
    const original = Array.from;
    Array.from = ((source: ArrayLike<unknown>, ...rest: unknown[]) => {
      lengths.push(source.length);
      return (original as (...a: unknown[]) => unknown[])(source, ...rest);
    }) as typeof Array.from;
    try {
      const five = Array.from({ length: 5 }, () => line(MAX_WIDE_ANGLE_POINTS_PER_CONSTRAINT));
      const over = line(MAX_WIDE_ANGLE_POINTS_PER_CONSTRAINT + 1);
      lengths.length = 0;
      expect(() => solveWideAngleCorrection(geometry, five)).toThrow(/more than 32768 constraint points in all/);
      expect(() => solveWideAngleCorrection(geometry, [over])).toThrow(/8193 points/);
    } finally {
      Array.from = original;
    }
    expect(Math.max(...lengths)).toBeLessThanOrEqual(MAX_WIDE_ANGLE_POINTS_PER_CONSTRAINT);
  });
});

describe('the renderer stops before the buffer, before every row and after the last (PEWORK-1393)', () => {
  const params = { k1: -0.05, blend: 0 }; // every pixel maps inside the source, so each one reads sixteen bytes of it

  /** A source whose byte reads are counted. */
  function counted(width: number, height: number) {
    let reads = 0;
    const data = new Proxy(new Uint8ClampedArray(width * height * 4).fill(255), {
      get(target, key) {
        if (typeof key === 'string' && /^\d+$/.test(key)) reads++;
        return Reflect.get(target, key) as unknown;
      },
    });
    return { source: image(width, height, data), reads: () => reads };
  }

  it('polls exactly once before the buffer, once before each of the rows and once after the last', () => {
    const width = 16;
    const height = 12;
    const polls = flipAfter(1_000_000);
    const out = renderWideAngleCorrected(flat(width, height), params, {}, { signal: polls });
    expect(out.invalidPixels).toBe(0);
    expect(polls.reads()).toBe(height + 2);
    const identity = flipAfter(1_000_000);
    renderWideAngleCorrected(flat(width, height), { k1: 0, blend: 0 }, {}, { signal: identity });
    expect(identity.reads()).toBe(1);
  });

  it.each([0, 1, 2, 3, 5, 11, 12, 13])(
    'with the abort raised at poll %s, exactly the rows before it have been read, and nothing is returned',
    (after) => {
      const width = 16;
      const height = 12;
      const { source, reads } = counted(width, height);
      const { value, error, requested } = withEmptyBuffers(() =>
        renderWideAngleCorrected(source, params, {}, { signal: flipAfter(after) })
      );
      expect(error).toBeInstanceOf(OperationAbortedError);
      expect(value).toBeUndefined();
      // poll 1 is before the buffer, polls 2 to 13 are before rows 0 to 11, poll 14 is after the last row
      expect(reads()).toBe(16 * width * Math.max(0, Math.min(after - 1, height)));
      expect(requested).toEqual(after === 0 ? [] : [width * height * 4]);
    }
  );

  it('returns the whole image when the abort comes after the last poll', () => {
    const out = renderWideAngleCorrected(flat(16, 12), params, {}, { signal: flipAfter(14) });
    expect(out.width).toBe(16);
    expect(out.invalidPixels).toBe(0);
  });
});

describe('what an abort throws (PEWORK-1393)', () => {
  const lines = [line(9), { ...line(9), kind: 'vertical' as const }];

  it('is a fresh OperationAbortedError named AbortError, not the reason the signal was given', () => {
    const controller = new AbortController();
    const reason = new Error('custom reason');
    controller.abort(reason);
    for (const run of [
      () => solveWideAngleCorrection({ width: 400, height: 300 }, lines, { signal: controller.signal }),
      () => renderWideAngleCorrected(flat(8, 6), { k1: 0.3, blend: 0 }, {}, { signal: controller.signal }),
    ]) {
      let caught: unknown;
      try {
        run();
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(OperationAbortedError);
      expect((caught as Error).name).toBe('AbortError');
      expect(caught).not.toBe(reason);
      expect((caught as Error & { cause?: unknown }).cause).toBeUndefined();
    }
  });

  it('lets a signal that throws when read throw its own error, before a buffer is made', () => {
    const broken = {
      get aborted(): boolean {
        throw new Error('signal unreadable');
      },
    } as unknown as AbortSignal;
    const source = flat(8, 6);
    const { error, requested } = withEmptyBuffers(() =>
      renderWideAngleCorrected(source, { k1: 0.3, blend: 0 }, {}, { signal: broken })
    );
    expect((error as Error).message).toBe('signal unreadable');
    expect(requested).toEqual([]);
    expect(() => solveWideAngleCorrection({ width: 400, height: 300 }, lines, { signal: broken })).toThrow(
      'signal unreadable'
    );
  });

  it('makes no buffer for a signal that is already aborted, with identity parameters or not', () => {
    for (const params of [
      { k1: 0, blend: 0 },
      { k1: 0.3, blend: 0.2 },
    ]) {
      const source = flat(8, 6);
      const { error, requested } = withEmptyBuffers(() =>
        renderWideAngleCorrected(source, params, {}, { signal: AbortSignal.abort() })
      );
      expect(error).toBeInstanceOf(OperationAbortedError);
      expect(requested).toEqual([]);
    }
  });
});

describe('the solve ends within a counted number of evaluations (PEWORK-1393)', () => {
  const geometry = { width: 400, height: 300 };
  const along = (n: number, kind: LineConstraint['kind'], skew = 0): LineConstraint => ({
    kind,
    points: Array.from({ length: n }, (_, k) => ({ x: 50 + k * 30, y: 40 + k * 20 * skew + (k % 3) })),
  });

  /** Counts how often the solve walks the first constraint: once to check it, once per evaluation, twice for the two RMS values. */
  function evaluations(constraints: LineConstraint[], maxIterations: number) {
    let walks = 0;
    const first = constraints[0]!;
    const points = first.points.slice();
    const iterate = points[Symbol.iterator].bind(points);
    points[Symbol.iterator] = () => {
      walks++;
      return iterate();
    };
    const solution = solveWideAngleCorrection(geometry, [{ ...first, points }, ...constraints.slice(1)], {
      maxIterations,
    });
    return { solution, evaluations: walks - 3 };
  }

  // 45 grid points and the identity, then per iteration at most five for the Jacobian and twenty damping tries, then the rank check
  const bound = (maxIterations: number) => 46 + 25 * maxIterations + 10;

  const cases: [string, () => LineConstraint[]][] = [
    [
      'duplicate points',
      () => [
        { kind: 'straight', points: [...along(9, 'straight', 1).points, ...along(9, 'straight', 1).points] },
        along(9, 'horizontal'),
      ],
    ],
    [
      'all points equal',
      () => [
        { kind: 'straight', points: Array.from({ length: 30 }, () => ({ x: 200, y: 150 })) },
        along(9, 'vertical'),
      ],
    ],
    [
      'collinear through the centre',
      () => [{ kind: 'straight', points: Array.from({ length: 40 }, (_, k) => ({ x: 20 + k * 9, y: 150 })) }],
    ],
    [
      'conflicting horizontal, vertical and straight on the same points',
      () => [along(12, 'horizontal', 1), along(12, 'vertical', 1), along(12, 'straight', 1)],
    ],
    [
      'huge coordinates',
      () => [
        { kind: 'straight', points: Array.from({ length: 9 }, (_, k) => ({ x: 1e150 * (k + 1), y: -1e150 * k })) },
        along(9, 'vertical'),
      ],
    ],
    [
      'coordinates that overflow',
      () => [
        {
          kind: 'straight',
          points: Array.from({ length: 9 }, (_, k) => ({ x: 1.7e308 * (k % 2 ? 1 : -1), y: 1.7e308 })),
        },
      ],
    ],
    [
      'weights that overflow',
      () => [
        { ...along(12, 'horizontal', 1), weight: 1e300 },
        { ...along(12, 'vertical', 1), weight: 1e300 },
      ],
    ],
    [
      'points on the principal point, which keep the fit from settling',
      () => [
        {
          kind: 'straight',
          points: [
            { x: 200, y: 150 },
            { x: 200, y: 150 },
            { x: 200, y: 150 },
          ],
        },
        along(9, 'straight', 1),
      ],
    ],
  ];

  it.each(cases)('%s', (_, make) => {
    for (const maxIterations of [0, 1, 60, MAX_WIDE_ANGLE_ITERATIONS]) {
      const { solution, evaluations: count } = evaluations(make(), maxIterations);
      expect(count, `maxIterations ${maxIterations}`).toBeLessThanOrEqual(bound(maxIterations));
      if (solution.ok) expect(solution.iterations).toBeLessThanOrEqual(maxIterations);
    }
  });

  it('refuses every non-finite coordinate and every iteration count that is not an integer from 0 to 500', () => {
    for (const bad of [Number.NaN, Infinity, -Infinity]) {
      for (const axis of ['x', 'y'] as const) {
        const base = along(5, 'straight', 1);
        const broken: LineConstraint = {
          ...base,
          points: base.points.map((p, i) => (i === 2 ? { ...p, [axis]: bad } : p)),
        };
        expect(() => solveWideAngleCorrection(geometry, [broken, along(9, 'horizontal')])).toThrow(RangeError);
      }
    }
    for (const maxIterations of [-1, 0.5, Number.NaN, Infinity, 501, 1e9, '5' as unknown as number]) {
      expect(() => solveWideAngleCorrection(geometry, [along(9, 'horizontal')], { maxIterations })).toThrow(RangeError);
    }
    expect(solveWideAngleCorrection(geometry, [along(9, 'horizontal')], { maxIterations: 0 })).toMatchObject({
      ok: true,
      iterations: 0,
    });
  });
});
