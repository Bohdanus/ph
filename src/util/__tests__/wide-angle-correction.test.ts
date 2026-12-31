import { describe, expect, it } from 'vitest';

import type { Point } from '../../contexts/general-types.ts';
import { OperationAbortedError } from '../fft2d.ts';
import {
  constraintResiduals,
  constraintRms,
  correctPoint,
  IDENTITY_WIDE_ANGLE,
  lensRadius,
  MAX_WIDE_ANGLE_CONSTRAINTS,
  MAX_WIDE_ANGLE_ITERATIONS,
  MAX_WIDE_ANGLE_PIXELS,
  MAX_WIDE_ANGLE_POINTS_PER_CONSTRAINT,
  MAX_WIDE_ANGLE_SIDE,
  MAX_WIDE_ANGLE_TOTAL_POINTS,
  renderWideAngleCorrected,
  sceneRadius,
  solveWideAngleCorrection,
  sourcePointForOutput,
  type LineConstraint,
  type WideAngleGeometry,
  type WideAngleParams,
} from '../wide-angle-correction.ts';

const geometry: WideAngleGeometry = { width: 400, height: 300 };
const HALF_DIAGONAL = 250;
const centre = { x: 200, y: 150 };

/** A scene point given in normalised rectilinear coordinates, as a pixel in the corrected output. */
const outputPixel = (nx: number, ny: number): Point => ({
  x: centre.x + nx * HALF_DIAGONAL,
  y: centre.y + ny * HALF_DIAGONAL,
});

function lineThrough(a: [number, number], b: [number, number], samples = 9): Point[] {
  return Array.from({ length: samples }, (_, k) => {
    const t = k / (samples - 1);
    return outputPixel(a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t);
  });
}

/** Scene lines in the ideal rectilinear image: five horizontals, five verticals and two diagonals. */
function sceneLines(): LineConstraint[] {
  const lines: LineConstraint[] = [];
  for (const y of [-0.5, -0.25, 0, 0.25, 0.5])
    lines.push({ kind: 'horizontal', points: lineThrough([-0.75, y], [0.75, y]) });
  for (const x of [-0.7, -0.35, 0, 0.35, 0.7])
    lines.push({ kind: 'vertical', points: lineThrough([x, -0.55], [x, 0.55]) });
  lines.push({ kind: 'straight', points: lineThrough([-0.7, -0.5], [0.7, 0.5]) });
  lines.push({ kind: 'straight', points: lineThrough([-0.7, 0.5], [0.6, -0.55]) });
  return lines;
}

/** What a lens with `truth` parameters would record: each scene point moved to its distorted source pixel. */
function throughLens(lines: readonly LineConstraint[], truth: WideAngleParams): LineConstraint[] {
  return lines.map((line) => ({ ...line, points: line.points.map((p) => sourcePointForOutput(truth, geometry, p)) }));
}

function maxStraightnessError(lines: readonly LineConstraint[], params: WideAngleParams): number {
  let worst = 0;
  for (const line of lines) {
    const corrected = line.points.map((p) => {
      const c = correctPoint(params, geometry, p);
      if (!c) throw new Error('uncorrectable point');
      return c;
    });
    for (const r of constraintResiduals(line.kind, corrected)) worst = Math.max(worst, Math.abs(r));
  }
  return worst;
}

const TRUTH: WideAngleParams = { k1: -0.2, blend: 0.6 };

describe('projection profile', () => {
  it('is monotone and inverts exactly, with a 90 degree limit at blend 1', () => {
    for (const blend of [0, 0.3, 1]) {
      let previous = 0;
      for (const rho of [0.05, 0.3, 0.9, 1.7, 4]) {
        const radius = lensRadius(rho, blend);
        expect(radius).toBeGreaterThan(previous);
        previous = radius;
        expect(sceneRadius(radius, blend)).toBeCloseTo(rho, 10);
      }
    }
    expect(sceneRadius(2.5, 1)).toBeNull();
  });
});

describe('sceneRadius domain (PEWORK-372)', () => {
  /** The bisection exactly as it was before this change, as the reference for valid input. */
  const legacy = (radius: number, blend: number): number | null => {
    if (radius === 0) return 0;
    if (blend === 0) return radius;
    let hi = 1;
    while (lensRadius(hi, blend) < radius) {
      hi *= 2;
      if (hi > 1e8) return null;
    }
    let lo = 0;
    for (let i = 0; i < 80; i++) {
      const mid = (lo + hi) / 2;
      if (lensRadius(mid, blend) < radius) lo = mid;
      else hi = mid;
    }
    return (lo + hi) / 2;
  };

  it("defect: the card's probe: NaN radius gave a small finite number, a negative radius at blend 0 gave -1", () => {
    expect(sceneRadius(Number.NaN, 1)).toBeNull();
    expect(sceneRadius(-1, 0)).toBeNull();
  });

  it.each([Number.NaN, -1, -1e-300, -Number.MIN_VALUE, -Infinity, Infinity])(
    'defect: radius %s is refused at every valid blend',
    (radius) => {
      for (const blend of [0, 0.25, 0.5, 1]) expect(sceneRadius(radius, blend), `blend ${blend}`).toBeNull();
    }
  );

  it.each([Number.NaN, -0.5, -1e-12, 1 + 1e-12, 1.5, 2, Infinity, -Infinity])(
    'defect: blend %s (outside [0, 1] or not a number) is refused',
    (blend) => {
      for (const radius of [0.3, 1, 1.99, 100]) expect(sceneRadius(radius, blend), `radius ${radius}`).toBeNull();
    }
  );

  it('defect: an invalid blend is refused even for a zero radius, where the old code answered 0', () => {
    expect(sceneRadius(0, Number.NaN)).toBeNull();
    expect(sceneRadius(0, 3)).toBeNull();
    expect(sceneRadius(0, -1)).toBeNull();
  });

  it('control: the legitimate zero radius stays 0 at every valid blend, including negative zero', () => {
    for (const blend of [0, 1e-9, 0.5, 1]) {
      expect(sceneRadius(0, blend)).toBe(0);
      expect(Object.is(sceneRadius(-0, blend), 0)).toBe(true);
    }
  });

  it('control: the blend endpoints stay valid and the asymptotic refusal is unchanged', () => {
    expect(sceneRadius(1, 0)).toBe(1);
    expect(sceneRadius(1, 1)).toBeCloseTo(4 / 3, 12);
    expect(lensRadius(sceneRadius(1, 1)!, 1)).toBeCloseTo(1, 12);
    expect(sceneRadius(2, 1)).toBeNull();
    expect(sceneRadius(2.0001, 1)).toBeNull();
    expect(sceneRadius(3, 1)).toBeNull();
    expect(sceneRadius(1e300, 0.5)).toBeNull();
    expect(sceneRadius(1.99, 1)).not.toBeNull();
  });

  it('control: valid input is bit-identical to the old bisection over blend 0..1 and radius 0..beyond the limit', () => {
    let seed = 4242;
    const next = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    const blends = [0, 1e-9, 0.1, 0.25, 0.5, 0.75, 0.9, 1 - 1e-9, 1];
    for (const blend of blends) {
      for (let i = 0; i < 400; i++) {
        const radius = [next() * 0.1, next() * 2, next() * 10, next() * 1e4, next() * 1e9][Math.floor(next() * 5)]!;
        const before = legacy(radius, blend);
        const after = sceneRadius(radius, blend);
        expect(Object.is(after, before), `blend ${blend} radius ${radius}: ${after} vs ${before}`).toBe(true);
      }
    }
  });

  it('control: the forward round trip still holds across the profile', () => {
    for (const blend of [0, 0.3, 0.7, 1]) {
      for (const rho of [0.01, 0.2, 1, 3, 20]) {
        const back = sceneRadius(lensRadius(rho, blend), blend);
        expect(back, `blend ${blend} rho ${rho}`).not.toBeNull();
        expect(back!).toBeCloseTo(rho, 9);
      }
    }
  });

  it('the consumers meet the refusal as an uncorrectable point, never as a made-up position', () => {
    const lens = { k1: 0, blend: Number.NaN } as WideAngleParams;
    expect(correctPoint(lens, geometry, { x: 300, y: 200 })).toBeNull();
    expect(correctPoint({ k1: 0, blend: 2 }, geometry, { x: 300, y: 200 })).toBeNull();
    expect(
      constraintRms(lens, geometry, [
        {
          kind: 'straight',
          points: [
            { x: 300, y: 200 },
            { x: 320, y: 210 },
            { x: 340, y: 220 },
          ],
        },
      ])
    ).toBe(Infinity);
  });
});

describe('straight-line residuals', () => {
  /** A near-vertical polyline at x = 100 with a fixed wobble and a tilt of either sign. */
  const wobbly = (tilt: number, reversed = false): Point[] => {
    // Symmetric about the middle point, so the wobble is uncorrelated with y and the tilt alone sets the sign of sxy.
    const wobble = [0.3, -0.2, 0.4, -0.1, 0.5, -0.1, 0.4, -0.2, 0.3];
    const points = wobble.map((w, i) => ({ x: 100 + w + tilt * (i - 4), y: 20 + 10 * i }));
    return reversed ? points.reverse() : points;
  };

  it('keeps the sign of the residuals across the near-vertical branch cut of the principal axis', () => {
    // A tilt of +1e-9 and of -1e-9 flips the sign of sxy, so atan2 jumps between +pi/2 and -pi/2.
    const plus = constraintResiduals('straight', wobbly(1e-9));
    const minus = constraintResiduals('straight', wobbly(-1e-9));
    expect(Math.max(...plus.map(Math.abs))).toBeGreaterThan(0.2);
    plus.forEach((r, i) => expect(r).toBeCloseTo(minus[i]!, 6));
    // The same holds a pixel-scale tilt either side, where the axis is not on the cut at all.
    constraintResiduals('straight', wobbly(0.02)).forEach((r, i) =>
      expect(r).toBeCloseTo(constraintResiduals('straight', wobbly(-0.02))[i]!, 1)
    );
  });

  it('fixes the sign by the direction of travel: the same line drawn the other way has opposite residuals', () => {
    for (const tilt of [1e-9, -1e-9, 0.3]) {
      const forward = constraintResiduals('straight', wobbly(tilt));
      const backward = constraintResiduals('straight', wobbly(tilt, true));
      forward.forEach((r, i) => expect(backward[forward.length - 1 - i]).toBeCloseTo(-r, 9));
    }
    // Positive on the side that (-dy, dx) points to: drawn downwards (+y) that is -x; drawn rightwards, +y.
    const down = constraintResiduals('straight', [
      { x: 0, y: 0 },
      { x: 1, y: 5 },
      { x: 0, y: 10 },
    ]);
    expect(down[1]).toBeLessThan(0);
    const right = constraintResiduals('straight', [
      { x: 0, y: 0 },
      { x: 5, y: 1 },
      { x: 10, y: 0 },
    ]);
    expect(right[1]).toBeGreaterThan(0);
  });
});

describe('frame validation', () => {
  it('refuses a focal length that is not a positive finite number, and a non-positive image size', () => {
    const p = { x: 10, y: 10 };
    const params = { k1: 0.1, blend: 0 };
    for (const focal of [0, -1, Number.NaN, Infinity]) {
      expect(() => correctPoint(params, { width: 40, height: 30, focal }, p)).toThrow(RangeError);
      expect(() => sourcePointForOutput(params, { width: 40, height: 30, focal }, p)).toThrow(RangeError);
    }
    expect(correctPoint(params, { width: 40, height: 30, focal: 0.5 }, p)).not.toBeNull();
    for (const [width, height] of [
      [0, 30],
      [40, -1],
      [Number.NaN, 30],
      [Infinity, 30],
    ]) {
      expect(() => correctPoint(params, { width, height }, p)).toThrow(RangeError);
    }
  });
});

describe('solveWideAngleCorrection', () => {
  it('makes distorted straight, horizontal and vertical lines straight', () => {
    const lines = throughLens(sceneLines(), TRUTH);
    const before = maxStraightnessError(lines, IDENTITY_WIDE_ANGLE);
    expect(before).toBeGreaterThan(3);

    const solution = solveWideAngleCorrection(geometry, lines);
    if (!solution.ok) throw new Error(solution.reason);
    expect(solution.converged).toBe(true);
    expect(solution.rmsBefore).toBeGreaterThan(2);
    expect(solution.rmsAfter).toBeLessThan(0.02);
    expect(maxStraightnessError(lines, solution.params)).toBeLessThan(0.05);
    expect(solution.residualCount).toBe(lines.reduce((total, l) => total + l.points.length, 0));
    expect(solution.jacobianCondition).toBeGreaterThan(1);
  });

  it('lands the corrected points on the ideal rectilinear positions', () => {
    const original = sceneLines();
    const lines = throughLens(original, TRUTH);
    const solution = solveWideAngleCorrection(geometry, lines);
    if (!solution.ok) throw new Error(solution.reason);
    let worst = 0;
    lines.forEach((line, i) =>
      line.points.forEach((p, j) => {
        const c = correctPoint(solution.params, geometry, p)!;
        const want = original[i].points[j];
        worst = Math.max(worst, Math.hypot(c.x - want.x, c.y - want.y));
      })
    );
    expect(worst).toBeLessThan(0.5);
  });

  it('still straightens lines whose clicked points carry sub-pixel noise', () => {
    let seed = 7;
    const jitter = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return (seed / 4294967296 - 0.5) * 0.6;
    };
    const lines = throughLens(sceneLines(), TRUTH).map((line) => ({
      ...line,
      points: line.points.map((p) => ({ x: p.x + jitter(), y: p.y + jitter() })),
    }));
    const solution = solveWideAngleCorrection(geometry, lines);
    if (!solution.ok) throw new Error(solution.reason);
    expect(constraintRms(solution.params, geometry, lines)).toBeLessThan(0.3);
    expect(constraintRms(solution.params, geometry, lines)).toBeLessThan(
      constraintRms(IDENTITY_WIDE_ANGLE, geometry, lines) / 10
    );
  });

  it('leaves input that is already straight unchanged: zero parameters, identity map, identical pixels', () => {
    const lines = sceneLines();
    const solution = solveWideAngleCorrection(geometry, lines);
    if (!solution.ok) throw new Error(solution.reason);
    expect(solution.params).toEqual({ k1: 0, blend: 0 });
    expect(solution.rmsAfter).toBeLessThan(1e-9);
    for (const line of lines) {
      for (const p of line.points) expect(correctPoint(solution.params, geometry, p)).toEqual(p);
    }
    const width = 40;
    const height = 30;
    const data = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < width * height; i++)
      data.set([(i * 7) % 256, (i * 13) % 256, (i * 29) % 256, 255 - (i % 5) * 30], i * 4);
    const source = { data, width, height, colorSpace: 'srgb' } as ImageData;
    const out = renderWideAngleCorrected(source, solution.params);
    expect(Array.from(out.data)).toEqual(Array.from(data));
  });

  it('is deterministic', () => {
    const lines = throughLens(sceneLines(), TRUTH);
    const a = solveWideAngleCorrection(geometry, lines);
    const b = solveWideAngleCorrection(geometry, lines);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    const source = {
      data: new Uint8ClampedArray(40 * 30 * 4).map((_, i) => (i * 31) % 256),
      width: 40,
      height: 30,
      colorSpace: 'srgb',
    } as ImageData;
    if (!a.ok) throw new Error(a.reason);
    expect(Array.from(renderWideAngleCorrected(source, a.params).data)).toEqual(
      Array.from(renderWideAngleCorrected(source, a.params).data)
    );
  });

  it('reports instead of guessing when there is nothing to fit', () => {
    expect(solveWideAngleCorrection(geometry, [])).toEqual({ ok: false, reason: 'no-constraints' });
    expect(solveWideAngleCorrection(geometry, [{ kind: 'straight', points: [{ x: 1, y: 1 }] }])).toEqual({
      ok: false,
      reason: 'no-constraints',
    });
    expect(() => solveWideAngleCorrection({ width: 0, height: 10 }, [])).toThrow(RangeError);
  });

  it('respects constraint weights when two constraints disagree', () => {
    const lines = throughLens(sceneLines(), TRUTH);
    const bent: LineConstraint = { kind: 'horizontal', points: lineThrough([-0.75, 0.1], [0.75, 0.3]) };
    const light = solveWideAngleCorrection(geometry, [...lines, { ...bent, weight: 1e-6 }]);
    const heavy = solveWideAngleCorrection(geometry, [...lines, { ...bent, weight: 50 }]);
    if (!light.ok || !heavy.ok) throw new Error('solve failed');
    expect(constraintRms(light.params, geometry, lines)).toBeLessThan(constraintRms(heavy.params, geometry, lines));
  });
});

describe('solveWideAngleCorrection: straight constraints on near-vertical lines', () => {
  /** Four verticals and two horizontals of the scene, all marked `straight`. */
  const allStraight = (): LineConstraint[] => [
    ...[-0.7, -0.35, 0.35, 0.7].map((x) => ({ kind: 'straight' as const, points: lineThrough([x, -0.55], [x, 0.55]) })),
    ...[-0.4, 0.4].map((y) => ({ kind: 'straight' as const, points: lineThrough([-0.75, y], [0.75, y]) })),
  ];

  it.each([
    { k1: -0.35, blend: 0.3 },
    { k1: -0.2, blend: 0.6 },
  ])('recovers %j from noise-free data, as it does with vertical and horizontal kinds', (truth) => {
    const straight = solveWideAngleCorrection(geometry, throughLens(allStraight(), truth));
    const typed = solveWideAngleCorrection(
      geometry,
      throughLens(
        allStraight().map((line, i) => ({ ...line, kind: i < 4 ? ('vertical' as const) : ('horizontal' as const) })),
        truth
      )
    );
    if (!straight.ok || !typed.ok) throw new Error('solve failed');
    expect(straight.converged).toBe(true);
    expect(straight.rmsAfter).toBeLessThan(0.01);
    expect(straight.params.k1).toBeCloseTo(truth.k1, 2);
    expect(straight.params.blend).toBeCloseTo(truth.blend, 2);
    // Same lines, same answer: the kind only changes how the residual is measured, not what it measures.
    expect(straight.params.k1).toBeCloseTo(typed.params.k1, 4);
    expect(straight.params.blend).toBeCloseTo(typed.params.blend, 3);
    expect(straight.jacobianCondition).toBeGreaterThan(10);
  });

  it('fits the documented scene with its five verticals relabelled straight', () => {
    const lines = throughLens(sceneLines(), TRUTH).map((line) =>
      line.kind === 'vertical' ? { ...line, kind: 'straight' as const } : line
    );
    const solution = solveWideAngleCorrection(geometry, lines);
    if (!solution.ok) throw new Error(solution.reason);
    expect(solution.params.k1).toBeCloseTo(-0.2, 2);
    expect(solution.params.blend).toBeCloseTo(0.6, 1);
    expect(solution.rmsAfter).toBeLessThan(0.01);
    expect(solution.jacobianCondition).toBeGreaterThan(30);
  });
});

describe('solveWideAngleCorrection: start grid and weights', () => {
  it('reaches a strong pincushion fit that Levenberg-Marquardt from the identity alone does not', () => {
    // Started at the identity this one stalls (60 iterations, not converged, 0.13 px left); the coarse start grid
    // puts it in the right basin, where it converges in a handful of iterations.
    const truth: WideAngleParams = { k1: 0.3, blend: 0.75 };
    const solution = solveWideAngleCorrection(geometry, throughLens(sceneLines(), truth));
    if (!solution.ok) throw new Error(solution.reason);
    expect(solution.converged).toBe(true);
    expect(solution.iterations).toBeLessThan(20);
    expect(solution.rmsAfter).toBeLessThan(0.01);
    expect(solution.params.k1).toBeCloseTo(0.3, 2);
    expect(solution.params.blend).toBeCloseTo(0.75, 2);
  });

  it('counts a weight like repeated constraints: weight 4 equals four identical lines', () => {
    const lines = throughLens(sceneLines(), TRUTH);
    const bent: LineConstraint = { kind: 'horizontal', points: lineThrough([-0.75, 0.2], [0.75, 0.215]) };
    const weighted = solveWideAngleCorrection(geometry, [...lines, { ...bent, weight: 4 }]);
    const repeated = solveWideAngleCorrection(geometry, [...lines, bent, bent, bent, bent]);
    const unweighted = solveWideAngleCorrection(geometry, [...lines, bent]);
    if (!weighted.ok || !repeated.ok || !unweighted.ok) throw new Error('solve failed');
    expect(weighted.params.k1).toBeCloseTo(repeated.params.k1, 5);
    expect(weighted.params.blend).toBeCloseTo(repeated.params.blend, 5);
    // The weight does something: at weight 4 the nearly-horizontal bent line pulls blend from 0.98 down to 0.28.
    expect(Math.abs(weighted.params.blend - unweighted.params.blend)).toBeGreaterThan(1e-3);
  });

  it('ignores a zero weight and refuses a negative or non-finite one by name, not as "uncorrectable"', () => {
    const lines = throughLens(sceneLines(), TRUTH);
    const bent: LineConstraint = { kind: 'horizontal', points: lineThrough([-0.75, 0.2], [0.75, 0.215]) };
    const base = solveWideAngleCorrection(geometry, lines);
    const zero = solveWideAngleCorrection(geometry, [...lines, { ...bent, weight: 0 }]);
    if (!base.ok || !zero.ok) throw new Error('solve failed');
    expect(zero.params.k1).toBeCloseTo(base.params.k1, 6);
    expect(zero.params.blend).toBeCloseTo(base.params.blend, 6);
    for (const weight of [-1, Number.NaN, Infinity, -Infinity]) {
      expect(() => solveWideAngleCorrection(geometry, [...lines, { ...bent, weight }])).toThrow(
        /weight .* must be a finite number >= 0/
      );
    }
  });
});

describe('solveWideAngleCorrection: invalid input is refused (PEWORK-1393)', () => {
  const lines = () => throughLens(sceneLines(), TRUTH);

  it.each([Number.NaN, Infinity, -Infinity])('throws for a constraint point coordinate of %s', (bad) => {
    for (const point of [
      { x: bad, y: 1 },
      { x: 1, y: bad },
    ]) {
      const broken: LineConstraint = { kind: 'straight', points: [{ x: 0, y: 0 }, point, { x: 5, y: 5 }] };
      expect(() => solveWideAngleCorrection(geometry, [...lines(), broken])).toThrow(RangeError);
    }
  });

  it('checks the weight of a constraint that is too short to fit as well', () => {
    const short: LineConstraint = { kind: 'straight', points: [{ x: 1, y: 1 }], weight: -1 };
    expect(() => solveWideAngleCorrection(geometry, [...lines(), short])).toThrow(RangeError);
  });

  it('counts the constraints with fewer than two points that it ignored', () => {
    const short: LineConstraint = { kind: 'straight', points: [{ x: 1, y: 1 }] };
    const solution = solveWideAngleCorrection(geometry, [short, ...lines(), { kind: 'vertical', points: [] }]);
    const clean = solveWideAngleCorrection(geometry, lines());
    if (!solution.ok || !clean.ok) throw new Error('solve failed');
    expect(clean.ignoredConstraints).toBe(0);
    expect(solution.ignoredConstraints).toBe(2);
    expect(solution.params).toEqual(clean.params);
  });

  it.each([
    { x: Number.NaN, y: 1 },
    { x: 1, y: Infinity },
    { x: -Infinity, y: 1 },
  ])('throws for the principal point %o at every entry point', (principal) => {
    const bad = { ...geometry, principal };
    const params = { k1: 0.1, blend: 0 };
    expect(() => solveWideAngleCorrection(bad, lines())).toThrow(RangeError);
    expect(() => correctPoint(params, bad, centre)).toThrow(RangeError);
    expect(() => sourcePointForOutput(params, bad, centre)).toThrow(RangeError);
    expect(() => constraintRms(params, bad, lines())).toThrow(RangeError);
    expect(() => renderWideAngleCorrected({ ...geometry, data: [] } as never, params, { principal })).toThrow(
      RangeError
    );
  });

  it.each([
    [40.5, 30],
    [40, 0.25],
  ])('throws for the non-integer image size %s x %s', (width, height) => {
    expect(() => solveWideAngleCorrection({ width, height }, lines())).toThrow(RangeError);
    expect(() => correctPoint({ k1: 0.1, blend: 0 }, { width, height }, centre)).toThrow(RangeError);
  });

  it.each([
    { ridge: -1 },
    { ridge: Number.NaN },
    { ridge: Infinity },
    { maxIterations: Infinity },
    { maxIterations: Number.NaN },
    { maxIterations: -1 },
    { maxIterations: 2.5 },
  ])('throws for the options %o', (options) => {
    expect(() => solveWideAngleCorrection(geometry, lines(), options)).toThrow(RangeError);
  });

  it('control: a zero ridge and zero iterations are valid options', () => {
    const exact = solveWideAngleCorrection(geometry, lines(), { ridge: 0 });
    const grid = solveWideAngleCorrection(geometry, lines(), { maxIterations: 0 });
    if (!exact.ok || !grid.ok) throw new Error('solve failed');
    expect(exact.converged).toBe(true);
    expect(exact.identifiable).toBe(true);
    expect(grid.iterations).toBe(0);
    expect(grid.converged).toBe(false);
  });
});

describe('solveWideAngleCorrection: fit status (PEWORK-1393)', () => {
  it('is not converged when not one step could be taken from the start and the gradient is not zero', () => {
    // Weights this large overflow the determinant of the normal equations, so no step is ever computed.
    const lines = throughLens(sceneLines(), TRUTH).map((line) => ({ ...line, weight: 1e160 }));
    const solution = solveWideAngleCorrection(geometry, lines);
    if (!solution.ok) throw new Error(solution.reason);
    expect(solution.iterations).toBe(0);
    expect(solution.converged).toBe(false);
  });

  it('is not converged when the steps only shrink to nothing while the cost still slopes', () => {
    // blend sits on its lower bound and the joint step, clamped there, goes uphill until the damping
    // leaves a step of under 1e-13. The gradient along k1 is still almost parallel to the residual.
    const solution = solveWideAngleCorrection({ width: 1341, height: 2970 }, [
      {
        kind: 'vertical',
        points: [
          { x: 128.8, y: 1508.4 },
          { x: 127.8, y: 339.2 },
        ],
      },
    ]);
    if (!solution.ok) throw new Error(solution.reason);
    expect(solution.rmsAfter).toBeGreaterThan(0.01);
    expect(solution.converged).toBe(false);
    expect(solution.identifiable).toBe(false);
  });

  it('says a good fit is identifiable and converged, also for lines that are already straight', () => {
    for (const lines of [sceneLines(), throughLens(sceneLines(), TRUTH)]) {
      const solution = solveWideAngleCorrection(geometry, lines);
      if (!solution.ok) throw new Error(solution.reason);
      expect(solution.converged).toBe(true);
      expect(solution.identifiable).toBe(true);
    }
  });

  it.each<[string, LineConstraint[]]>([
    ['all-zero weights', throughLens(sceneLines(), TRUTH).map((line) => ({ ...line, weight: 0 }))],
    [
      'two-point straight constraints',
      throughLens(sceneLines(), TRUTH).map((line) => ({ kind: 'straight', points: [line.points[0], line.points[8]] })),
    ],
    [
      'one two-point horizontal constraint, one number for two parameters',
      [{ kind: 'horizontal', points: [outputPixel(-0.6, 0.3), outputPixel(0.5, 0.35)] }],
    ],
    ['a line through the principal point', [{ kind: 'straight', points: lineThrough([-0.6, -0.4], [0.6, 0.4]) }]],
  ])('says %s cannot identify the parameters', (_, lines) => {
    const solution = solveWideAngleCorrection(geometry, lines);
    if (!solution.ok) throw new Error(solution.reason);
    expect(solution.identifiable).toBe(false);
  });
});

/**
 * sqrt(largest / smallest eigenvalue) of J^T J at `params`, J taken by central differences from the public point map,
 * with the two ridge rows (default weight 1e-6) the solver adds.
 */
function conditionAt(params: WideAngleParams, lines: readonly LineConstraint[]): number {
  const residuals = (p: WideAngleParams) =>
    lines.flatMap((line) =>
      constraintResiduals(
        line.kind,
        line.points.map((point) => correctPoint(p, geometry, point)!)
      )
    );
  const step = 1e-6;
  const ridge = 1e-3 * Math.hypot(geometry.width / 2, geometry.height / 2);
  const columns = (['k1', 'blend'] as const).map((axis) => {
    const low = residuals({ ...params, [axis]: params[axis] - step });
    const high = residuals({ ...params, [axis]: params[axis] + step });
    const data = high.map((v, i) => (v - low[i]!) / (2 * step));
    return [...data, axis === 'k1' ? ridge : 0, axis === 'blend' ? ridge : 0];
  });
  const dot = (a: number[], b: number[]) => a.reduce((t, v, i) => t + v * b[i]!, 0);
  const [a, b] = columns as [number[], number[]];
  const mean = (dot(a, a) + dot(b, b)) / 2;
  const disc = Math.hypot((dot(a, a) - dot(b, b)) / 2, dot(a, b));
  return Math.sqrt((mean + disc) / (mean - disc));
}

describe('solveWideAngleCorrection: honest status (PEWORK-1393)', () => {
  it('leaves a zero-weighted line out of the fit, also one the model can correct only for some strengths', () => {
    const lines = throughLens(sceneLines(), TRUTH);
    // Far outside the frame: past the fold of every barrel model the fit should be able to reach.
    const off: LineConstraint = {
      kind: 'straight',
      weight: 0,
      points: [
        { x: -4000, y: 0 },
        { x: 4000, y: 300 },
      ],
    };
    const base = solveWideAngleCorrection(geometry, lines);
    const withOff = solveWideAngleCorrection(geometry, [...lines, off]);
    if (!base.ok || !withOff.ok) throw new Error('solve failed');
    expect(withOff.params).toEqual(base.params);
    expect(withOff.iterations).toBe(base.iterations);
    expect(withOff.converged).toBe(true);
  });

  it('leaves a zero-weighted line out of both RMS figures and the point count, so a fit cannot report Infinity', () => {
    const lines = throughLens(sceneLines().slice(0, 4), { k1: -0.3, blend: 0 });
    // The top edge of the frame: no k1 = -0.3 lens can have recorded its corners.
    const edge: LineConstraint = {
      kind: 'straight',
      weight: 0,
      points: [
        { x: 0, y: 0 },
        { x: 400, y: 0 },
      ],
    };
    const base = solveWideAngleCorrection(geometry, lines);
    const solution = solveWideAngleCorrection(geometry, [...lines, edge]);
    if (!base.ok || !solution.ok) throw new Error('solve failed');
    expect(solution.converged).toBe(true);
    expect(Number.isFinite(solution.rmsAfter)).toBe(true);
    expect(solution).toEqual(base);
    expect(constraintRms(solution.params, geometry, [...lines, edge])).toBe(solution.rmsAfter);
  });

  it('keeps both RMS figures finite when every weight is zero', () => {
    const lines = throughLens(sceneLines(), TRUTH).map((line) => ({ ...line, weight: 0 }));
    const solution = solveWideAngleCorrection(geometry, lines);
    expect(solution).toMatchObject({ ok: true, rmsBefore: 0, rmsAfter: 0, residualCount: 0, identifiable: false });
  });

  it.each([0, 1])('reports the condition at the returned pair when it stops after %i iterations', (maxIterations) => {
    const lines = throughLens(sceneLines(), TRUTH);
    const solution = solveWideAngleCorrection(geometry, lines, { maxIterations });
    if (!solution.ok) throw new Error(solution.reason);
    expect(solution.converged).toBe(false);
    expect(solution.jacobianCondition / conditionAt(solution.params, lines)).toBeCloseTo(1, 5);
  });

  it('reports an infinite condition when the returned pair has no neighbourhood to difference', () => {
    const truth = { k1: -0.3, blend: 0 };
    // A point a billionth inside the largest radius k1 = -0.3 can produce: any stronger k1 cannot correct it.
    const radius = (2 / (3 * Math.sqrt(0.9))) * (1 - 1e-9) * 250;
    const atFold: LineConstraint = {
      kind: 'horizontal',
      weight: 1e-12,
      points: [
        { x: 200 + radius, y: 150 },
        { x: 210, y: 150 },
      ],
    };
    const solution = solveWideAngleCorrection(geometry, [...throughLens(sceneLines(), truth), atFold], {
      maxIterations: 0,
    });
    if (!solution.ok) throw new Error(solution.reason);
    expect(solution.params).toEqual(truth);
    expect(solution.jacobianCondition).toBe(Infinity);
  });

  it.each(['Horizontal', 'diagonal', '', undefined])('refuses the constraint kind %o', (kind) => {
    const bad = { kind: kind as never, points: throughLens(sceneLines(), TRUTH)[0]!.points };
    expect(() => solveWideAngleCorrection(geometry, [...throughLens(sceneLines(), TRUTH), bad])).toThrow(RangeError);
  });

  it('measures lines with fewer than two points as the fit treats them: not at all', () => {
    const line = throughLens(sceneLines(), TRUTH)[0]!;
    const alone = constraintRms(IDENTITY_WIDE_ANGLE, geometry, [line]);
    expect(alone).toBeGreaterThan(1);
    const short: LineConstraint[] = [
      { kind: 'straight', points: [] },
      { kind: 'horizontal', points: [{ x: 10, y: 10 }] },
    ];
    expect(constraintRms(IDENTITY_WIDE_ANGLE, geometry, [line, ...short])).toBe(alone);
    expect(constraintRms(TRUTH, geometry, short)).toBe(0);
  });
});

describe('renderWideAngleCorrected', () => {
  /** R = x, G = y, opaque: linear in position, so a bilinear sample of it reads back the position exactly. */
  const ramp = (width: number, height: number): ImageData => {
    const data = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) data.set([x, y, 0, 255], (y * width + x) * 4);
    }
    return { data, width, height, colorSpace: 'srgb' } as ImageData;
  };

  it('samples through the principal point and focal length the fit was made with', () => {
    const width = 256;
    const height = 192;
    const source = ramp(width, height);
    const params: WideAngleParams = { k1: -0.12, blend: 0.4 };
    const fit = { width, height, principal: { x: 150, y: 100 }, focal: 0.6 };
    const out = renderWideAngleCorrected(source, params, { principal: fit.principal, focal: fit.focal });
    const centred = renderWideAngleCorrected(source, params);
    let checked = 0;
    let moved = 0;
    for (let y = 8; y < height; y += 11) {
      for (let x = 8; x < width; x += 13) {
        const p = sourcePointForOutput(params, fit, { x: x + 0.5, y: y + 0.5 });
        if (!(p.x >= 0.5 && p.x <= width - 0.5 && p.y >= 0.5 && p.y <= height - 0.5)) continue;
        const o = (y * width + x) * 4;
        expect(Math.abs(out.data[o]! - (p.x - 0.5))).toBeLessThanOrEqual(0.51);
        expect(Math.abs(out.data[o + 1]! - (p.y - 0.5))).toBeLessThanOrEqual(0.51);
        expect(out.data[o + 3]).toBe(255);
        checked++;
        // The geometry-less render reads somewhere else here, so this cannot pass by accident.
        if (Math.abs(centred.data[o]! - out.data[o]!) > 3) moved++;
      }
    }
    expect(checked).toBeGreaterThan(40);
    expect(moved).toBeGreaterThan(40);
  });

  it('refuses a bad focal length like the other entry points', () => {
    expect(() => renderWideAngleCorrected(ramp(8, 8), { k1: 0.1, blend: 0 }, { focal: 0 })).toThrow(RangeError);
  });

  it('leaves pixels transparent where the forward model samples outside the source, with no edge smear', () => {
    const width = 80;
    const height = 60;
    const source = ramp(width, height);
    const params: WideAngleParams = { k1: 0.3, blend: 0 };
    const out = renderWideAngleCorrected(source, params);
    let outside = 0;
    let inside = 0;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const p = sourcePointForOutput(params, { width, height }, { x: x + 0.5, y: y + 0.5 });
        const alpha = out.data[(y * width + x) * 4 + 3]!;
        if (p.x >= 0 && p.x <= width && p.y >= 0 && p.y <= height) {
          expect(alpha).toBe(255);
          inside++;
        } else {
          expect(alpha).toBe(0);
          outside++;
        }
      }
    }
    expect(outside).toBeGreaterThan(100);
    expect(inside).toBeGreaterThan(1000);
  });

  it('turns a curved image of a straight line into a straight one', () => {
    const width = 400;
    const height = 300;
    // draw the lens image of a vertical scene line at nx = 0.55 as a 2 px wide stroke
    const data = new Uint8ClampedArray(width * height * 4);
    const stamp = (p: Point) => {
      for (const dx of [-1, 0]) {
        const x = Math.round(p.x) + dx;
        const y = Math.round(p.y);
        if (x >= 0 && x < width && y >= 0 && y < height) data.set([255, 255, 255, 255], (y * width + x) * 4);
      }
    };
    for (let k = 0; k <= 2000; k++)
      stamp(sourcePointForOutput(TRUTH, geometry, outputPixel(0.55, -0.55 + (1.1 * k) / 2000)));
    const source = { data, width, height, colorSpace: 'srgb' } as ImageData;

    const lines = throughLens(sceneLines(), TRUTH);
    const solution = solveWideAngleCorrection(geometry, lines);
    if (!solution.ok) throw new Error(solution.reason);
    const out = renderWideAngleCorrected(source, solution.params);

    const centroids = (image: ImageData, rows: [number, number]) => {
      const xs: number[] = [];
      for (let y = rows[0]; y < rows[1]; y++) {
        let weight = 0;
        let sum = 0;
        for (let x = 0; x < image.width; x++) {
          const value = image.data[(y * image.width + x) * 4] * (image.data[(y * image.width + x) * 4 + 3] / 255);
          weight += value;
          sum += value * (x + 0.5);
        }
        if (weight > 0) xs.push(sum / weight);
      }
      return xs;
    };
    const spread = (xs: number[]) => Math.max(...xs) - Math.min(...xs);
    const rows: [number, number] = [60, 240];
    const bentSpread = spread(centroids(source, rows));
    const fixed = centroids(out, rows);
    expect(fixed.length).toBeGreaterThan(150);
    expect(bentSpread).toBeGreaterThan(4);
    // the stroke itself is rasterised to whole pixels, so about one pixel of spread is the drawing, not the fit
    expect(spread(fixed)).toBeLessThan(2);
    expect(spread(fixed)).toBeLessThan(bentSpread / 3);
  });
});

/** An image of one value in every byte: opaque white by default, fully transparent for 0. */
const flat = (width: number, height: number, value = 255): ImageData =>
  ({ data: new Uint8ClampedArray(width * height * 4).fill(value), width, height, colorSpace: 'srgb' }) as ImageData;

describe('valid input gives what it gave before the work bounds (PEWORK-1393)', () => {
  // Every number and byte below except `invalidPixels` was computed by the module as it was before the change.
  it('pins a representative solve and a small render', () => {
    const solution = solveWideAngleCorrection(geometry, throughLens(sceneLines(), TRUTH));
    if (!solution.ok) throw new Error(solution.reason);
    // The fit is iterative and moves with the last bit of the platform's trigonometry (about 1e-10 here on hosted Linux),
    // so its answers are compared to 1e-8, not to the digits one platform printed. The residual before it is a closed form.
    expect(solution.params.k1).toBeCloseTo(-0.20013348211805923, 8);
    expect(solution.params.blend).toBeCloseTo(0.5988964859015924, 8);
    expect(solution.rmsBefore).toBeCloseTo(3.511933960263552, 10);
    expect(solution.rmsAfter).toBeCloseTo(0.0006056014755817735, 8);
    expect(solution.jacobianCondition).toBeCloseTo(50.335574576385596, 4);
    // Recorded as 4; library noise moved other fits by up to 12 steps either way.
    expect(Math.abs(solution.iterations - 4)).toBeLessThanOrEqual(12);
    expect(solution).toMatchObject({
      converged: true,
      identifiable: true,
      residualCount: 108,
      ignoredConstraints: 0,
    });

    const source = flat(8, 6);
    for (let i = 0; i < 48; i++)
      source.data.set([(i * 37) % 256, (i * 91) % 256, (i * 53) % 256, i % 7 === 3 ? 0 : 255 - (i % 4) * 40], i * 4);
    const out = renderWideAngleCorrected(source, { k1: 0.45, blend: 0.25 });
    const rows = Array.from({ length: 6 }, (_, y) =>
      Array.from(out.data.slice(y * 32, (y + 1) * 32), (v) => v.toString(16).padStart(2, '0')).join('')
    );
    expect(rows).toEqual([
      '00000000122d1ae942a25eb74ab66a099670ccfdbfad11cf8846539d00000000',
      '000000003864aae4496da32697e9477dba4882fecda9a4d32cb29ea200000000',
      '000000004ea464469a66baa2bfc1ee87e31c25ff0f7c5dd533b39aa500000000',
      '000000009fdf37a6c0495db1e69896870cf3cbff335207d557ab367f00000000',
      '00000000bf93b2e4d33d31b3166d478837c770fe5a28a9afa9ab504100000000',
      '00000000da6562e943daa6b73553e4895ca41cf3a65a8621b57e9b9d00000000',
    ]);
    expect(out.invalidPixels).toBe(12);
  });
});

describe('work bounds (PEWORK-1393)', () => {
  /** The scene's already straight lines, stretched over an image of another size. */
  const linesFor = (width: number, height: number): LineConstraint[] =>
    sceneLines().map((line) => ({
      ...line,
      points: line.points.map((p) => ({ x: (p.x / geometry.width) * width, y: (p.y / geometry.height) * height })),
    }));
  const level = (samples = 2): LineConstraint => ({
    kind: 'horizontal',
    points: lineThrough([-0.5, 0.2], [0.5, 0.2], samples),
  });

  it.each([
    [MAX_WIDE_ANGLE_SIDE + 1, 1, /image side 30001 exceeds 30000/],
    [1, MAX_WIDE_ANGLE_SIDE + 1, /image side 30001 exceeds 30000/],
    [1e9, 1e9, /image side/],
  ])('solve and render refuse a %s x %s image', (width, height, message) => {
    const source = { width, height, data: new Uint8ClampedArray(0), colorSpace: 'srgb' } as ImageData;
    expect(() => solveWideAngleCorrection({ width, height }, linesFor(400, 300))).toThrow(message);
    expect(() => renderWideAngleCorrected(source, IDENTITY_WIDE_ANGLE)).toThrow(message);
  });

  it('refuses to render an image one column over the area limit, which the solve still takes', () => {
    const source = { width: 5001, height: 5000, data: new Uint8ClampedArray(0), colorSpace: 'srgb' } as ImageData;
    expect(() => renderWideAngleCorrected(source, IDENTITY_WIDE_ANGLE)).toThrow(
      /image of 25005000 pixels exceeds 25000000/
    );
    expect(solveWideAngleCorrection({ width: 5001, height: 5000 }, linesFor(400, 300), { maxIterations: 0 }).ok).toBe(
      true
    );
  });

  it('solves for a photo too large to render, since the solve does not work per pixel', () => {
    const lines = linesFor(6240, 4160);
    expect(solveWideAngleCorrection({ width: 6240, height: 4160 }, lines, { maxIterations: 0 }).ok).toBe(true);
  });

  it('supports a 12 megapixel photo, and solves images at the side and area limits', () => {
    for (const [width, height] of [
      [4000, 3000],
      [6016, 4016],
      [5000, MAX_WIDE_ANGLE_PIXELS / 5000],
      [MAX_WIDE_ANGLE_SIDE, 800],
    ]) {
      expect(solveWideAngleCorrection({ width, height }, linesFor(width, height)).ok, `${width} x ${height}`).toBe(
        true
      );
    }
    const out = renderWideAngleCorrected(flat(4000, 3000), IDENTITY_WIDE_ANGLE);
    expect(out.data.length).toBe(48_000_000);
    expect(out.invalidPixels).toBe(0);
  });

  it('takes the largest number of constraints and refuses one more', () => {
    const full = Array.from({ length: MAX_WIDE_ANGLE_CONSTRAINTS }, () => level());
    expect(solveWideAngleCorrection(geometry, full, { maxIterations: 0 }).ok).toBe(true);
    expect(() => solveWideAngleCorrection(geometry, [...full, level()])).toThrow(/257 constraints, more than 256/);
  });

  it('takes the longest constraint and refuses one point more', () => {
    const longest = level(MAX_WIDE_ANGLE_POINTS_PER_CONSTRAINT);
    const longer = level(MAX_WIDE_ANGLE_POINTS_PER_CONSTRAINT + 1);
    expect(solveWideAngleCorrection(geometry, [longest], { maxIterations: 0 }).ok).toBe(true);
    expect(() => solveWideAngleCorrection(geometry, [longer])).toThrow(/8193 points on one constraint, more than 8192/);
  });

  it('takes the largest number of points over all constraints and refuses more', () => {
    const longest = level(MAX_WIDE_ANGLE_POINTS_PER_CONSTRAINT);
    const full = Array.from(
      { length: MAX_WIDE_ANGLE_TOTAL_POINTS / MAX_WIDE_ANGLE_POINTS_PER_CONSTRAINT },
      () => longest
    );
    expect(solveWideAngleCorrection(geometry, full, { maxIterations: 0 }).ok).toBe(true);
    expect(() => solveWideAngleCorrection(geometry, [...full, level(1)])).toThrow(/more than 32768 constraint points/);
  });

  it('takes the largest maxIterations and refuses one more', () => {
    const lines = throughLens(sceneLines(), TRUTH);
    expect(solveWideAngleCorrection(geometry, lines, { maxIterations: MAX_WIDE_ANGLE_ITERATIONS }).ok).toBe(true);
    expect(() => solveWideAngleCorrection(geometry, lines, { maxIterations: MAX_WIDE_ANGLE_ITERATIONS + 1 })).toThrow(
      /maxIterations 501 must be an integer from 0 to 500/
    );
  });
});

describe('cancellation (PEWORK-1393)', () => {
  const input = () => throughLens(sceneLines(), TRUTH);
  const POINTS = 108;
  const LONGEST_LINE = 9;

  /** The lines with every read of a point's x counted, and `onRead` told the running count. */
  function counted(lines: readonly LineConstraint[], onRead: (reads: number) => void = () => {}) {
    let reads = 0;
    const wrapped = lines.map((line) => ({
      ...line,
      points: line.points.map(({ x, y }) => ({
        get x() {
          onRead(++reads);
          return x;
        },
        y,
      })),
    }));
    return { lines: wrapped, reads: () => reads };
  }

  /** A solve during which the signal is aborted as point read number `abortAt` happens. */
  function solveAbortedAt(abortAt: number) {
    const controller = new AbortController();
    const probe = counted(input(), (reads) => {
      if (reads === abortAt) controller.abort();
    });
    const run = () => solveWideAngleCorrection(geometry, probe.lines, { signal: controller.signal });
    return { run, reads: probe.reads };
  }

  it('solve: an already aborted signal stops it before any evaluation', () => {
    const probe = counted(input());
    const signal = AbortSignal.abort();
    expect(() => solveWideAngleCorrection(geometry, probe.lines, { signal })).toThrow(OperationAbortedError);
    expect(probe.reads()).toBe(POINTS);
    expect(() => solveWideAngleCorrection(geometry, [], { signal })).toThrow(OperationAbortedError);
  });

  it('solve: stops within one constraint of an abort, at any stage, with no result', () => {
    const whole = counted(input());
    const unaborted = solveWideAngleCorrection(geometry, whole.lines, { signal: new AbortController().signal });
    expect(unaborted).toEqual(solveWideAngleCorrection(geometry, input()));
    const total = whole.reads();

    // In order: the start grid, later in the grid, the fit, and the rank check after it.
    for (const abortAt of [POINTS + 1, POINTS * 10 + 4, Math.floor(total * 0.75), total - POINTS * 3]) {
      const solve = solveAbortedAt(abortAt);
      expect(solve.run, `abort at read ${abortAt}`).toThrow(OperationAbortedError);
      expect(solve.reads() - abortAt, `abort at read ${abortAt}`).toBeLessThan(LONGEST_LINE);
    }
    // Raised on the very last read, when every evaluation is done: still no result.
    expect(solveAbortedAt(total).run).toThrow(OperationAbortedError);
  });

  it.each([IDENTITY_WIDE_ANGLE, TRUTH])('render: an already aborted signal gives no image for %o', (params) => {
    expect(() => renderWideAngleCorrected(flat(8, 6), params, {}, { signal: AbortSignal.abort() })).toThrow(
      OperationAbortedError
    );
  });

  it('render: stops within one row of an abort, and never returns part of an image', () => {
    const width = 16;
    const height = 12;
    // `blend` is read once by the parameter check and then, with k1 > 0 and no pixel centre on the principal point,
    // exactly twice per pixel.
    const render = (abortAt: number) => {
      const controller = new AbortController();
      let reads = 0;
      const params = {
        k1: 0.1,
        get blend() {
          if (++reads === abortAt) controller.abort();
          return 0.6;
        },
      };
      const run = () => renderWideAngleCorrected(flat(width, height), params, {}, { signal: controller.signal });
      return { run, reads: () => reads };
    };
    const whole = render(0);
    expect(whole.run().data).toEqual(renderWideAngleCorrected(flat(width, height), { k1: 0.1, blend: 0.6 }).data);
    expect(whole.reads()).toBe(1 + 2 * width * height);

    const midFrame = 1 + 2 * width * 3 + 1;
    const stopped = render(midFrame);
    expect(stopped.run).toThrow(OperationAbortedError);
    expect(stopped.reads() - midFrame).toBeLessThan(2 * width);
    expect(render(1 + 2 * width * height).run).toThrow(OperationAbortedError);
  });
});

describe('renderWideAngleCorrected: invalid pixels (PEWORK-1393)', () => {
  /** An independent count: valid means the sampled point is in the image and `correctPoint` brings it back. */
  function countByRoundTrip(params: WideAngleParams, g: WideAngleGeometry) {
    let outside = 0;
    let folded = 0;
    for (let y = 0; y < g.height; y++) {
      for (let x = 0; x < g.width; x++) {
        const pixel = { x: x + 0.5, y: y + 0.5 };
        const p = sourcePointForOutput(params, g, pixel);
        if (!(p.x >= 0 && p.x <= g.width && p.y >= 0 && p.y <= g.height)) {
          outside++;
          continue;
        }
        const back = correctPoint(params, g, p);
        if (!back || Math.hypot(back.x - pixel.x, back.y - pixel.y) > 1e-3) folded++;
      }
    }
    return { outside, folded };
  }

  it.each<[string, WideAngleParams, Pick<WideAngleGeometry, 'principal' | 'focal'>, 'outside' | 'folded']>([
    ['corners with no source', { k1: 0.3, blend: 0 }, {}, 'outside'],
    ['a barrel fold inside the frame', { k1: -0.6, blend: 0 }, {}, 'folded'],
    ['a fold behind a stereographic part', { k1: -0.6, blend: 0.5 }, {}, 'folded'],
    [
      'a fold about another principal point and focal',
      { k1: -0.5, blend: 0.3 },
      { principal: { x: 20, y: 15 }, focal: 0.8 },
      'folded',
    ],
  ])('counts %s', (_, params, fit, kind) => {
    const expected = countByRoundTrip(params, { width: 80, height: 60, ...fit });
    expect(expected[kind]).toBeGreaterThan(50);
    const out = renderWideAngleCorrected(flat(80, 60), params, fit);
    expect(out.invalidPixels).toBe(expected.outside + expected.folded);
    // Only the pixels outside the source are transparent; folded ones are painted as they were before.
    let transparent = 0;
    for (let i = 3; i < out.data.length; i += 4) if (out.data[i] === 0) transparent++;
    expect(transparent).toBe(expected.outside);
  });

  it('takes the size from the source when a whole geometry is passed as the fit', () => {
    const source = flat(80, 60);
    const params = { k1: 0.3, blend: 0 };
    const own = renderWideAngleCorrected(source, params, { focal: 1 });
    const whole: WideAngleGeometry = { width: 4000, height: 3000, focal: 1 };
    const reused = renderWideAngleCorrected(source, params, whole);
    expect(reused.invalidPixels).toBe(own.invalidPixels);
    expect(reused.data).toEqual(own.data);
  });

  it.each([
    { k1: -0.6, blend: 1.0001 },
    { k1: -0.6, blend: -0.01 },
    { k1: Number.NaN, blend: 0 },
  ])('refuses to render %o, which the point maps have no answer for', (params) => {
    expect(() => renderWideAngleCorrected(flat(8, 6), params)).toThrow(RangeError);
  });

  it('refuses a sparse list of points as invalid input', () => {
    const sparse = [{ kind: 'straight', points: new Array(3) }] as unknown as LineConstraint[];
    expect(() => solveWideAngleCorrection(geometry, sparse)).toThrow(/finite coordinates/);
  });

  it('counts the whole frame when nothing maps into the source', () => {
    const out = renderWideAngleCorrected(flat(8, 6), { k1: 0.3, blend: 0 }, { principal: { x: 1e6, y: 1e6 } });
    expect(out.invalidPixels).toBe(48);
    expect(out.data.every((v) => v === 0)).toBe(true);
  });

  it('does not count a valid mapping onto transparent source pixels', () => {
    const params = { k1: 0.3, blend: 0 };
    const clear = renderWideAngleCorrected(flat(80, 60, 0), params).invalidPixels;
    expect(clear).toBeLessThan(80 * 60);
    expect(clear).toBe(renderWideAngleCorrected(flat(80, 60), params).invalidPixels);
  });
});
