/**
 * PEWORK-2088: a stroke that starts from a selection rasterizes it into a mask of its own, which the accumulator takes
 * instead of copying. A base mask the caller keeps is still copied and left alone.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createQuickSelectionAccumulator,
  createQuickSelectionAccumulatorFromOwnedMask,
  rasterizeSelectionState,
  type QuickSelectionAccumulator,
} from '../quickSelection.ts';
import { encodeRasterSelectionMask } from '../../util/selection-mask.ts';
import type { Selection } from '../../contexts/general-types.ts';

const seeded = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

/** What a stroke reads of a fresh accumulator. */
const stateOf = ({ mask, width, height, preview, selectedPixelCount }: QuickSelectionAccumulator) => ({
  mask: mask.join(''),
  width,
  height,
  selectedPixelCount,
  preview: {
    mask: preview.mask.join(''),
    width: preview.width,
    height: preview.height,
    scale: preview.scale,
    pixelCounts: preview.pixelCounts?.join(',') ?? null,
  },
});

afterEach(() => vi.unstubAllGlobals());

describe('a Quick Selection accumulator taking a freshly made base mask', () => {
  it('starts in the same state as one that copies it, over sizes, fills and preview budgets', () => {
    const random = seeded(2088);
    const pick = <T>(values: readonly T[]) => values[Math.floor(random() * values.length)]!;
    let coarse = 0;

    for (let run = 0; run < 400; run += 1) {
      const size = { width: pick([0, 1, 2, 7, 16, 33]), height: pick([1, 3, 8, 21]) };
      const budget = pick([1, 5, 40, 250_000]);
      const fill = pick([0, 0.05, 0.5, 1]);
      // Any nonzero byte counts as selected, so the values vary.
      const base = Uint8Array.from({ length: size.width * size.height }, () =>
        random() < fill ? pick([1, 2, 255]) : 0
      );
      const original = base.slice();
      const owned = base.slice();

      const copied = createQuickSelectionAccumulator(size, base, budget);
      const taken = createQuickSelectionAccumulatorFromOwnedMask(size, owned, budget);

      expect(stateOf(taken), `run ${run}`).toEqual(stateOf(copied));
      expect(taken.mask === owned, `run ${run}: takes the mask`).toBe(true);
      expect(taken.preview.mask === owned, `run ${run}: previews it`).toBe(taken.preview.scale === 1);
      expect(copied.mask === base, `run ${run}: copies the caller's`).toBe(false);
      expect(base.join(''), `run ${run}: the caller's mask`).toBe(original.join(''));
      if (taken.preview.scale > 1) coarse += 1;
    }

    expect(coarse).toBeGreaterThan(50);
  });

  it.each([
    ['shorter', 7],
    ['longer', 30],
  ])('copies a %s mask, as the public route does', (_, length) => {
    const size = { width: 4, height: 3 };
    const base = new Uint8Array(length).fill(1);

    const taken = createQuickSelectionAccumulatorFromOwnedMask(size, base);

    expect(taken.mask === base).toBe(false);
    expect(taken.mask).toHaveLength(12);
    expect(stateOf(taken)).toEqual(stateOf(createQuickSelectionAccumulator(size, base.slice())));
  });

  it('starts empty without a base mask', () => {
    const size = { width: 4, height: 3 };

    const taken = createQuickSelectionAccumulatorFromOwnedMask(size, null);

    expect(stateOf(taken)).toEqual(stateOf(createQuickSelectionAccumulator(size)));
  });

  it('makes no second raster-sized mask', () => {
    const size = { width: 1200, height: 900 };
    const base = new Uint8Array(size.width * size.height).fill(1);
    const lengths: number[] = [];
    vi.stubGlobal(
      'Uint8Array',
      new Proxy(Uint8Array, {
        construct(target, list, newTarget) {
          const made = Reflect.construct(target, list, newTarget) as Uint8Array;
          lengths.push(made.length);
          return made;
        },
      })
    );

    createQuickSelectionAccumulatorFromOwnedMask(size, base);

    // Only the coarse preview grid is allocated.
    expect(lengths).toEqual([400 * 300]);
  });
});

/** What lets the accumulator take the mask: no two calls, and no cache, share one. */
describe('the selection rasterizer', () => {
  const size = { width: 6, height: 4 };
  const square: Selection = {
    id: 'square',
    isActive: true,
    geometry: 'polygon',
    sourceTool: 'quick-selection',
    lifecycle: 'committed',
    pos: { x: 1, y: 1, width: 2, height: 2 },
    points: [
      [
        { x: 0, y: 0 },
        { x: 2, y: 0 },
        { x: 2, y: 2 },
        { x: 0, y: 2 },
      ],
    ],
  };
  const packed: Selection = {
    ...square,
    rasterMask: encodeRasterSelectionMask(new Uint8Array([1, 1, 1, 1]), 2, 2, { x: 0, y: 0, width: 2, height: 2 })!,
  };

  it.each([
    ['an outline', square],
    ['a packed selection', packed],
  ])('gives each call a mask of its own for %s', (_, selection) => {
    const first = rasterizeSelectionState(selection, size, { x: 0, y: 0 });
    const asMade = first.join('');
    createQuickSelectionAccumulatorFromOwnedMask(size, first);
    first.fill(1);

    const second = rasterizeSelectionState(selection, size, { x: 0, y: 0 });

    expect(asMade).toContain('1');
    expect(second === first).toBe(false);
    expect(second.join('')).toBe(asMade);
  });
});
