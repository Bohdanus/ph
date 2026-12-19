import { describe, expect, it } from 'vitest';
import {
  estimateSmudgePickupWork,
  estimateSmudgeStrokeWork,
  planSmudgePickup,
  smudgeStrokeExceedsWork,
  SMUDGE_SLOW_STROKE_TEXELS,
} from '../smudgePickup.ts';
import { emitStrokeDabs, visitStrokeDabs } from '../../util/smudge-spline.ts';

describe('Smudge planning work', () => {
  it('matches the historical walk and work across clipping, curves and threshold crossings', () => {
    const canvas = { width: 8000, height: 6000 };
    let below = 0,
      above = 0;
    for (const size of [2, 20, 500, 1000]) {
      for (const length of [0, 1, 100, 800, 3000, 6500]) {
        for (const preserveTexture of [false, true]) {
          const points = Array.from({ length: 31 }, (_, i) => ({
            x: -40 + (length * i) / 30,
            y: 80 + 20 * Math.sin(i / 3),
          }));
          points.splice(3, 0, points[2], { x: NaN, y: 0 });
          const args = { toolName: 'smudge' as const, size, hardness: 50, strength: 60, points, preserveTexture };
          const plan = planSmudgePickup(args, canvas);
          const expected = plan ? estimateSmudgePickupWork(plan) : 0;
          const actual = estimateSmudgeStrokeWork(args, canvas);
          expect(actual).toBe(expected);
          for (const threshold of [0, expected - 1, expected, expected + 1, SMUDGE_SLOW_STROKE_TEXELS]) {
            expect(smudgeStrokeExceedsWork(args, canvas, threshold)).toBe(expected > threshold);
          }
          if (actual > SMUDGE_SLOW_STROKE_TEXELS) above++;
          else below++;
          const centres: { x: number; y: number }[] = [];
          visitStrokeDabs(points, { diameter: size }, (x, y) => centres.push({ x, y }));
          expect(centres).toEqual(emitStrokeDabs(points, { diameter: size }).map(({ x, y }) => ({ x, y })));
        }
      }
    }
    expect(below).toBeGreaterThan(0);
    expect(above).toBeGreaterThan(0);
  });

  it('preserves the strict threshold at adjacent dab counts and on release', () => {
    const canvas = { width: 10000, height: 10000 };
    const outcomes: boolean[] = [];
    for (let end = 20; end <= 5000; end += 20) {
      const args = {
        toolName: 'smudge' as const,
        size: 500,
        hardness: 50,
        strength: 60,
        points: [
          { x: 20, y: 20 },
          { x: end, y: 20 },
        ],
      };
      const plan = planSmudgePickup(args, canvas)!;
      const expected = estimateSmudgePickupWork(plan) > SMUDGE_SLOW_STROKE_TEXELS;
      expect(estimateSmudgeStrokeWork(args, canvas) > SMUDGE_SLOW_STROKE_TEXELS).toBe(expected);
      expect(smudgeStrokeExceedsWork(args, canvas, SMUDGE_SLOW_STROKE_TEXELS)).toBe(expected);
      outcomes.push(expected);
    }
    const crossing = outcomes.indexOf(true);
    expect(crossing).toBeGreaterThan(0);
    expect(outcomes[crossing - 1]).toBe(false);
  });

  it('stops visiting dabs only when requested, without changing their prefix', () => {
    const points = [
      { x: 10, y: 10 },
      { x: 2000, y: 100 },
      { x: 3000, y: 10 },
    ];
    const all = emitStrokeDabs(points, { diameter: 20 });
    const prefix: { x: number; y: number }[] = [];
    visitStrokeDabs(
      points,
      { diameter: 20 },
      (x, y) => prefix.push({ x, y }),
      () => prefix.length === 5
    );
    expect(prefix).toEqual(all.slice(0, 5).map(({ x, y }) => ({ x, y })));
    expect(all.length).toBeGreaterThan(prefix.length);
  });

  it('returns zero for empty, clipped and zero-strength strokes', () => {
    const args = { toolName: 'smudge' as const, size: 20, hardness: 50, strength: 60, points: [{ x: -500, y: -500 }] };
    const canvas = { width: 100, height: 100 };
    expect(estimateSmudgeStrokeWork(args, canvas)).toBe(0);
    expect(estimateSmudgeStrokeWork({ ...args, points: [] }, canvas)).toBe(0);
    expect(estimateSmudgeStrokeWork({ ...args, strength: 0 }, canvas)).toBe(0);
  });
});
