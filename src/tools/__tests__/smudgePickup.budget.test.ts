import { beforeEach, describe, expect, it, vi } from 'vitest';

// The shipped smudge is replaced by a spy: this file checks WHEN the pickup processor hands over to it.
const legacy = vi.fn((_params: unknown) => (_args: unknown) => ['legacy-result']);
vi.mock('../smudge.ts', () => ({ smudge: (params: unknown) => legacy(params) }));

import {
  SMUDGE_PICKUP_MAX_REGION_PIXELS,
  SMUDGE_PICKUP_MAX_TEXTURE_REGION_PIXELS,
  planSmudgePickup,
  smudgePickup,
  smudgePickupWithinBudget,
  type SmudgePickupToolArgs,
} from '../smudgePickup.ts';

const stroke = (size: number, extra: Partial<SmudgePickupToolArgs> = {}): SmudgePickupToolArgs => ({
  toolName: 'smudge',
  size,
  hardness: 70,
  strength: 90,
  points: [
    { x: 20, y: 20 },
    { x: 4900, y: 4900 },
  ],
  ...extra,
});

describe('smudgePickup resource budget', () => {
  beforeEach(() => {
    legacy.mockClear();
  });

  it('keeps the budgets where the measured working memory puts them', () => {
    // About 37 bytes per region pixel plain and about 113 with texture, measured on a full-diagonal stroke (2M to 24M pixels, 9 Dec 2026).
    expect(SMUDGE_PICKUP_MAX_REGION_PIXELS * 37).toBeLessThan(1e9);
    expect(SMUDGE_PICKUP_MAX_TEXTURE_REGION_PIXELS * 113).toBeLessThan(1e9);
    expect(SMUDGE_PICKUP_MAX_TEXTURE_REGION_PIXELS).toBeLessThan(SMUDGE_PICKUP_MAX_REGION_PIXELS);
  });

  it('accepts a normal stroke and rejects a full-diagonal stroke on a very large canvas', () => {
    const small = planSmudgePickup(
      stroke(40, {
        points: [
          { x: 100, y: 100 },
          { x: 600, y: 300 },
        ],
      }),
      { width: 4000, height: 3000 }
    )!;
    expect(smudgePickupWithinBudget(small, stroke(40))).toBe(true);

    const huge = planSmudgePickup(stroke(40), { width: 5000, height: 5000 })!;
    expect(huge.region.width * huge.region.height).toBeGreaterThan(SMUDGE_PICKUP_MAX_REGION_PIXELS);
    expect(smudgePickupWithinBudget(huge, stroke(40))).toBe(false);
  });

  it('applies the tighter limit when texture is preserved', () => {
    const args = stroke(40, {
      preserveTexture: true,
      points: [
        { x: 50, y: 50 },
        { x: 3200, y: 2800 },
      ],
    });
    const plan = planSmudgePickup(args, { width: 4000, height: 3000 })!;
    const pixels = plan.region.width * plan.region.height;
    expect(pixels).toBeGreaterThan(SMUDGE_PICKUP_MAX_TEXTURE_REGION_PIXELS);
    expect(pixels).toBeLessThan(SMUDGE_PICKUP_MAX_REGION_PIXELS);
    expect(smudgePickupWithinBudget(plan, args)).toBe(false);
    expect(smudgePickupWithinBudget(plan, { ...args, preserveTexture: false })).toBe(true);
  });

  it('hands an over-budget stroke to the shipped smudge before allocating anything, with the same arguments', () => {
    const args = stroke(40);
    const bitmap = {} as ImageBitmap;
    const result = smudgePickup({ bitmap, size: { width: 5000, height: 5000 } })(args);
    expect(result).toEqual(['legacy-result']);
    expect(legacy).toHaveBeenCalledTimes(1);
    expect(legacy.mock.calls[0][0]).toEqual({ bitmap, size: { width: 5000, height: 5000 } });
  });
});
