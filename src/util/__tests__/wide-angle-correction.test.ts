import { describe, expect, it } from 'vitest';

import type { Point } from '../../contexts/general-types.ts';
import {
  constraintResiduals,
  constraintRms,
  correctPoint,
  IDENTITY_WIDE_ANGLE,
  lensRadius,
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

describe('renderWideAngleCorrected', () => {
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
