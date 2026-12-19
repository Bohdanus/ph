import { describe, expect, it, vi } from 'vitest';
import {
  estimateSmudgePickupWork,
  estimateSmudgeStrokeWork,
  planSmudgePickup,
  smudgeStrokeExceedsWork,
  SMUDGE_SLOW_STROKE_TEXELS,
} from '../smudgePickup.ts';

// Counts how many dab centres the guard's walk actually produces. The walk is the part of the per-move cost that the
// card asks to bound, and counting it is deterministic where a stopwatch is not.
const walked = vi.hoisted(() => ({ visits: 0 }));
vi.mock('../../util/smudge-spline.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../util/smudge-spline.ts')>();
  return {
    ...actual,
    visitStrokeDabs: (
      points: Parameters<typeof actual.visitStrokeDabs>[0],
      options: Parameters<typeof actual.visitStrokeDabs>[1],
      visit: (x: number, y: number) => void,
      stop?: () => boolean
    ) =>
      actual.visitStrokeDabs(
        points,
        options,
        (x, y) => {
          walked.visits++;
          visit(x, y);
        },
        stop
      ),
  };
});

const base = { toolName: 'smudge' as const, hardness: 50, strength: 60 };

/** What the planner (untouched by PEWORK-1048) says the stroke costs: the oracle for every case below. */
const planned = (args: Parameters<typeof planSmudgePickup>[0], canvas: { width: number; height: number }) => {
  const plan = planSmudgePickup(args, canvas);
  return plan ? estimateSmudgePickupWork(plan) : 0;
};

describe('Smudge guard: gaps the first test file leaves open', () => {
  it('treats a non-positive or non-finite strength as the identity for a stroke that is on the canvas', () => {
    const canvas = { width: 4000, height: 3000 };
    const points = [
      { x: 100, y: 100 },
      { x: 900, y: 400 },
    ];
    for (const strength of [0, -5, Number.NaN, undefined]) {
      const args = { ...base, size: 20, points, strength } as Parameters<typeof planSmudgePickup>[0];
      expect(planned(args, canvas)).toBe(0);
      expect(estimateSmudgeStrokeWork(args, canvas)).toBe(0);
      expect(smudgeStrokeExceedsWork(args, canvas, 0)).toBe(false);
    }
    // The same stroke at a positive strength is real work, so the cases above are not vacuous.
    expect(estimateSmudgeStrokeWork({ ...base, size: 20, points, strength: 0.5 }, canvas)).toBeGreaterThan(0);
  });

  it('treats points that are not an array as the identity', () => {
    const canvas = { width: 400, height: 300 };
    const args = { ...base, size: 20, points: undefined } as unknown as Parameters<typeof planSmudgePickup>[0];
    expect(estimateSmudgeStrokeWork(args, canvas)).toBe(0);
    expect(smudgeStrokeExceedsWork(args, canvas, 0)).toBe(false);
  });

  it('counts a click, and a stroke that collapses to one point, as exactly one dab', () => {
    const canvas = { width: 800, height: 600 };
    const p = { x: 300, y: 300 };
    for (const points of [[p], [p, { ...p }, { ...p }], [p, { x: Number.NaN, y: 0 }]]) {
      const args = { ...base, size: 20, points };
      const expected = planned(args, canvas);
      expect(expected).toBeGreaterThan(0);
      expect(estimateSmudgeStrokeWork(args, canvas)).toBe(expected);
      expect(smudgeStrokeExceedsWork(args, canvas, expected - 1)).toBe(true);
      expect(smudgeStrokeExceedsWork(args, canvas, expected)).toBe(false);
    }
  });

  it('agrees with the planner on all four canvas edges, at half-pixel offsets, for odd tips and texture settings', () => {
    const canvas = { width: 120, height: 90 };
    let touching = 0;
    let clipped = 0;
    for (const size of [1, 3, 7, 20, 21]) {
      for (const texture of [
        {},
        { preserveTexture: true },
        { preserveTexture: true, textureScale: 1 },
        { preserveTexture: true, textureScale: 7.5 },
        { preserveTexture: true, textureScale: 16 },
      ]) {
        for (const edge of ['left', 'right', 'top', 'bottom'] as const) {
          for (let d = -100; d <= 12; d += 0.5) {
            const a =
              edge === 'left'
                ? { x: d, y: 40 }
                : edge === 'right'
                  ? { x: canvas.width - 1 - d, y: 40 }
                  : edge === 'top'
                    ? { x: 40, y: d }
                    : { x: 40, y: canvas.height - 1 - d };
            const b = edge === 'left' || edge === 'right' ? { x: a.x + 3, y: a.y } : { x: a.x, y: a.y + 3 };
            const args = { ...base, size, ...texture, points: [a, b] };
            const expected = planned(args, canvas);
            expect(estimateSmudgeStrokeWork(args, canvas)).toBe(expected);
            expect(smudgeStrokeExceedsWork(args, canvas, 0)).toBe(expected > 0);
            if (expected > 0) touching++;
            else clipped++;
          }
        }
      }
    }
    expect(touching).toBeGreaterThan(0);
    expect(clipped).toBeGreaterThan(0);
  });

  it('classifies every exact multiple of the per-dab cost, and one either side of it, as the planner does', () => {
    const canvas = { width: 100_000, height: 100_000 };
    const args = {
      ...base,
      size: 500,
      points: [
        { x: 100, y: 100 },
        { x: 1900, y: 100 },
      ],
    };
    const plan = planSmudgePickup(args, canvas)!;
    const dabs = plan.dabs.length;
    const perDab = estimateSmudgePickupWork(plan) / dabs;
    expect(Number.isInteger(perDab)).toBe(true);
    expect(dabs).toBeGreaterThan(50);
    for (let k = 0; k <= dabs + 1; k++) {
      for (const threshold of [perDab * k - 1, perDab * k, perDab * k + 1]) {
        expect(smudgeStrokeExceedsWork(args, canvas, threshold)).toBe(perDab * dabs > threshold);
      }
    }
  });

  it('still finds the crossing when the first dabs past the threshold lie wholly off the canvas', () => {
    const canvas = { width: 1000, height: 800 };
    const entering = {
      ...base,
      size: 500,
      points: [
        { x: -10000, y: 400 },
        { x: -300, y: 400 },
        { x: 600, y: 400 },
      ],
    };
    const expected = planned(entering, canvas);
    expect(expected).toBeGreaterThan(SMUDGE_SLOW_STROKE_TEXELS);
    expect(smudgeStrokeExceedsWork(entering, canvas, SMUDGE_SLOW_STROKE_TEXELS)).toBe(true);
    expect(estimateSmudgeStrokeWork(entering, canvas)).toBe(expected);

    // A stroke that never reaches the canvas is the identity however many dabs it has.
    const never = {
      ...base,
      size: 500,
      points: [
        { x: -10000, y: 400 },
        { x: -5000, y: 400 },
      ],
    };
    expect(planned(never, canvas)).toBe(0);
    expect(smudgeStrokeExceedsWork(never, canvas, 0)).toBe(false);
  });

  it('walks only as many dabs as it takes to cross the threshold, and all of them when it is not crossed', () => {
    const canvas = { width: 1 << 20, height: 1 << 20 };
    const args = {
      ...base,
      size: 500,
      points: Array.from({ length: 800 }, (_, i) => ({ x: 100 + i * 8, y: 400 + 60 * Math.sin(i / 9) })),
    };
    const plan = planSmudgePickup(args, canvas)!;
    const dabs = plan.dabs.length;
    const perDab = estimateSmudgePickupWork(plan) / dabs;
    expect(dabs).toBeGreaterThan(300);

    for (const threshold of [0, perDab - 1, perDab, 5 * perDab, 5 * perDab + 1, SMUDGE_SLOW_STROKE_TEXELS]) {
      walked.visits = 0;
      expect(smudgeStrokeExceedsWork(args, canvas, threshold)).toBe(true);
      // The first dab whose cumulative cost is strictly above the threshold, and not one more.
      expect(walked.visits).toBe(Math.floor(threshold / perDab) + 1);
    }

    // Not crossed: the whole stroke is walked, once.
    walked.visits = 0;
    expect(smudgeStrokeExceedsWork(args, canvas, perDab * dabs)).toBe(false);
    expect(walked.visits).toBe(dabs);
  });
});
