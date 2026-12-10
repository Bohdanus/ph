import { describe, expect, it } from 'vitest';
import {
  SMUDGE_MAX_RETENTION,
  SMUDGE_MIN_STEP_PX,
  SMUDGE_REFERENCE_TRAVEL,
  compensatedRate,
  emitStrokeDabs,
  smudgeRetention,
} from '../smudge-spline.ts';

describe('emitStrokeDabs', () => {
  it('returns nothing for an empty path and a single dab for a click', () => {
    expect(emitStrokeDabs([], { diameter: 20 })).toEqual([]);
    expect(emitStrokeDabs([{ x: 5, y: 6 }], { diameter: 20 })).toEqual([{ x: 5, y: 6, step: 0 }]);
    expect(
      emitStrokeDabs(
        [
          { x: 5, y: 6 },
          { x: 5, y: 6 },
        ],
        { diameter: 20 }
      )
    ).toEqual([{ x: 5, y: 6, step: 0 }]);
  });

  it('places equally spaced dabs on a straight line, starting and ending on the points', () => {
    const dabs = emitStrokeDabs(
      [
        { x: 10, y: 10 },
        { x: 110, y: 10 },
      ],
      { diameter: 50, spacing: 0.1 }
    );
    expect(dabs[0]).toEqual({ x: 10, y: 10, step: 0 });
    expect(dabs[dabs.length - 1].x).toBeCloseTo(110, 6);
    for (let index = 1; index < dabs.length - 1; index += 1) {
      expect(dabs[index].step).toBeCloseTo(5, 6);
      expect(dabs[index].y).toBeCloseTo(10, 9);
    }
    // 100 px at 5 px = 20 steps, the last one landing exactly on the end point.
    expect(dabs).toHaveLength(21);
    expect(dabs.reduce((sum, dab) => sum + dab.step, 0)).toBeCloseTo(100, 6);
  });

  it('keeps spacing uniform ACROSS segment boundaries instead of restarting at each', () => {
    const points = [0, 7, 14, 23, 31, 40, 52].map((x) => ({ x, y: 0 }));
    const dabs = emitStrokeDabs(points, { diameter: 30, spacing: 0.1 });
    for (let index = 1; index < dabs.length - 1; index += 1) expect(dabs[index].step).toBeCloseTo(3, 6);
  });

  it('is deterministic and independent of how finely the same straight path is sampled', () => {
    const coarse = emitStrokeDabs(
      [
        { x: 0, y: 0 },
        { x: 60, y: 0 },
      ],
      { diameter: 40, spacing: 0.1 }
    );
    const fine = emitStrokeDabs(
      Array.from({ length: 61 }, (_, x) => ({ x, y: 0 })),
      { diameter: 40, spacing: 0.1 }
    );
    expect(
      emitStrokeDabs(
        [
          { x: 0, y: 0 },
          { x: 60, y: 0 },
        ],
        { diameter: 40, spacing: 0.1 }
      )
    ).toEqual(coarse);
    expect(fine).toHaveLength(coarse.length);
    fine.forEach((dab, index) => expect(dab.x).toBeCloseTo(coarse[index].x, 4));
  });

  it('passes through every control point of a curve (interpolating, not approximating)', () => {
    const points = [
      { x: 0, y: 0 },
      { x: 40, y: 30 },
      { x: 80, y: -10 },
      { x: 120, y: 25 },
    ];
    const dabs = emitStrokeDabs(points, { diameter: 8, spacing: 0.05, minStep: 0.1 });
    for (const point of points) {
      const nearest = Math.min(...dabs.map((dab) => Math.hypot(dab.x - point.x, dab.y - point.y)));
      expect(nearest).toBeLessThan(0.2);
    }
  });

  it('does not form a cusp or loop on a sharp reversal (centripetal)', () => {
    const dabs = emitStrokeDabs(
      [
        { x: 0, y: 0 },
        { x: 100, y: 0 },
        { x: 100.5, y: 1 },
        { x: 0, y: 2 },
      ],
      { diameter: 10, spacing: 0.1 }
    );
    const maxX = Math.max(...dabs.map((dab) => dab.x));
    // A uniform Catmull-Rom overshoots far past the turn; the centripetal one stays close to it.
    expect(maxX).toBeLessThan(106);
  });

  it('drops non-finite points and never emits NaN', () => {
    const dabs = emitStrokeDabs(
      [
        { x: 0, y: 0 },
        { x: Number.NaN, y: 3 },
        { x: 20, y: Number.POSITIVE_INFINITY },
        { x: 30, y: 0 },
      ],
      { diameter: 10 }
    );
    expect(dabs.length).toBeGreaterThan(1);
    for (const dab of dabs) {
      expect(Number.isFinite(dab.x)).toBe(true);
      expect(Number.isFinite(dab.y)).toBe(true);
      expect(Number.isFinite(dab.step)).toBe(true);
    }
  });

  it('never emits dabs closer than the minimum step and caps the dab count on a huge path', () => {
    const tiny = emitStrokeDabs(
      [
        { x: 0, y: 0 },
        { x: 30, y: 0 },
      ],
      { diameter: 1, spacing: 0.001 }
    );
    for (let index = 1; index < tiny.length - 1; index += 1)
      expect(tiny[index].step).toBeGreaterThanOrEqual(SMUDGE_MIN_STEP_PX - 1e-9);

    const huge = emitStrokeDabs(
      [
        { x: 0, y: 0 },
        { x: 1_000_000, y: 0 },
      ],
      { diameter: 10, maxDabs: 500 }
    );
    expect(huge.length).toBeLessThanOrEqual(501);
    expect(huge[huge.length - 1].x).toBeCloseTo(1_000_000, 3);
  });
});

describe('smudgeRetention', () => {
  const diameter = 100;
  const reference = SMUDGE_REFERENCE_TRAVEL * diameter;

  it('equals the strength over exactly the reference travel', () => {
    expect(smudgeRetention(0.8, reference, diameter)).toBeCloseTo(0.8, 12);
  });

  it('is spacing invariant: n small steps retain exactly what one big step does', () => {
    const one = smudgeRetention(0.7, reference * 4, diameter);
    let many = 1;
    for (let step = 0; step < 64; step += 1) many *= smudgeRetention(0.7, (reference * 4) / 64, diameter);
    expect(many).toBeCloseTo(one, 10);
  });

  it('caps at SMUDGE_MAX_RETENTION unless infinite carry is on, and handles the edges', () => {
    expect(smudgeRetention(1, reference, diameter)).toBeCloseTo(SMUDGE_MAX_RETENTION, 12);
    expect(smudgeRetention(1, reference, diameter, true)).toBe(1);
    expect(smudgeRetention(0, reference, diameter)).toBe(0);
    expect(smudgeRetention(0.5, 0, diameter)).toBe(1);
    expect(smudgeRetention(Number.NaN, reference, diameter)).toBe(0);
  });
});

describe('compensatedRate', () => {
  it('is the identity over the reference travel and composes across smaller steps', () => {
    const diameter = 80;
    const reference = SMUDGE_REFERENCE_TRAVEL * diameter;
    expect(compensatedRate(0.3, reference, diameter)).toBeCloseTo(0.3, 12);
    let remaining = 1;
    for (let step = 0; step < 40; step += 1) remaining *= 1 - compensatedRate(0.3, reference / 40, diameter);
    expect(1 - remaining).toBeCloseTo(0.3, 10);
    expect(compensatedRate(1, 0.01, diameter)).toBe(1);
    expect(compensatedRate(0, reference, diameter)).toBe(0);
  });
});
