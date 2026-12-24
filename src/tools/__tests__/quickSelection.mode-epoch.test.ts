import { describe, expect, it } from 'vitest';
import {
  appendQuickSelectionStrokeSeeds,
  createQuickSelectionAccumulator,
  createQuickSelectionStrokeSeedSampler,
  growAlongStroke,
  type QuickSelectionToolArgs,
} from '../quickSelection.ts';
import { appendBrushDabCenters, createBrushDabCenterSampler } from '../../util/brush-engine.ts';
import type { Point } from '../../contexts/general-types.ts';

type Mode = QuickSelectionToolArgs['mode'];
type Move = { point: Point; mode: Mode };

/** Square blocks, each a distinct colour, so every block is exactly one contiguous region. */
const WIDTH = 48;
const HEIGHT = 32;
const BLOCK = 8;
const blockOf = (x: number, y: number) => Math.floor(y / BLOCK) * (WIDTH / BLOCK) + Math.floor(x / BLOCK);

function blockImage(): ImageData {
  const data = new Uint8ClampedArray(WIDTH * HEIGHT * 4);
  for (let y = 0; y < HEIGHT; y += 1) {
    for (let x = 0; x < WIDTH; x += 1) {
      data.set([blockOf(x, y) * 10, 0, 0, 255], (y * WIDTH + x) * 4);
    }
  }
  return { data, width: WIDTH, height: HEIGHT, colorSpace: 'srgb' } as ImageData;
}

/** The production pipeline: one streamed sampler and one accumulator for the whole stroke. */
function runStroke(moves: Move[], size: number, imageData = blockImage()): Uint8Array {
  const sampler = createQuickSelectionStrokeSeedSampler(size);
  const accumulator = createQuickSelectionAccumulator({ width: WIDTH, height: HEIGHT }, null);
  moves.forEach(({ point, mode }, index) => {
    const seeds = appendQuickSelectionStrokeSeeds(sampler, point, index === moves.length - 1, mode);
    growAlongStroke(accumulator, imageData, seeds, { tolerance: 0, mode });
  });
  return accumulator.mask;
}

/** Reference with no cache at all: every seed of every dab paints its whole block, in order. */
function uncachedStroke(moves: Move[], size: number): Uint8Array {
  const centers = createBrushDabCenterSampler(size, 25);
  const { offsets } = createQuickSelectionStrokeSeedSampler(size);
  const mask = new Uint8Array(WIDTH * HEIGHT);
  moves.forEach(({ point, mode }, index) => {
    for (const center of appendBrushDabCenters(centers, [point], index === moves.length - 1)) {
      for (const offset of offsets) {
        const x = Math.floor(center.x + offset.x);
        const y = Math.floor(center.y + offset.y);
        if (x < 0 || y < 0 || x >= WIDTH || y >= HEIGHT) continue;
        const block = blockOf(x, y);
        for (let py = 0; py < HEIGHT; py += 1) {
          for (let px = 0; px < WIDTH; px += 1) {
            if (blockOf(px, py) === block) mask[py * WIDTH + px] = mode === 'add' ? 1 : 0;
          }
        }
      }
    }
  });
  return mask;
}

const selectedBlocks = (mask: Uint8Array): number[] => {
  const blocks = new Set<number>();
  mask.forEach((value, index) => {
    if (value === 1) blocks.add(blockOf(index % WIDTH, Math.floor(index / WIDTH)));
  });
  return [...blocks].sort((a, b) => a - b);
};

const along = (x: number, mode: Mode): Move => ({ point: { x, y: 4 }, mode });

describe('Quick Selection seed dedupe is scoped to one contiguous mode', () => {
  it('subtracts, then adds again, on pixels the same stroke already visited', () => {
    const add = [along(4, 'add'), along(20, 'add')];
    expect(selectedBlocks(runStroke(add, 1))).toEqual([0, 1, 2]);

    const thenSubtract = [...add, along(4, 'subtract')];
    expect(selectedBlocks(runStroke(thenSubtract, 1))).toEqual([]);

    const thenAddAgain = [...thenSubtract, along(12, 'add')];
    expect(selectedBlocks(runStroke(thenAddAgain, 1))).toEqual([0, 1]);

    const thenSubtractAgain = [...thenAddAgain, along(4, 'subtract')];
    expect(selectedBlocks(runStroke(thenSubtractAgain, 1))).toEqual([]);
  });

  it('matches an uncached ordered reference across random paths with mode reversals', () => {
    let state = 0x1306;
    const random = () => {
      state = (Math.imul(state, 48271) >>> 0) % 0x7fffffff;
      return state / 0x7fffffff;
    };
    const image = blockImage();
    for (let run = 0; run < 150; run += 1) {
      const size = [1, 3, 12][run % 3]!;
      const moves: Move[] = [];
      let mode: Mode = 'add';
      for (let step = 0; step < 8; step += 1) {
        if (random() < 0.4) mode = mode === 'add' ? 'subtract' : 'add';
        // A coarse grid makes the path cross its own earlier pixels often.
        moves.push({
          point: { x: Math.floor(random() * 6) * BLOCK + 3, y: Math.floor(random() * 2) * BLOCK + 3 },
          mode,
        });
      }
      expect(runStroke(moves, size, image), `run ${run}: ${JSON.stringify(moves)}`).toEqual(
        uncachedStroke(moves, size)
      );
    }
  });

  it('repeats no work while the mode is unchanged', () => {
    const sampler = createQuickSelectionStrokeSeedSampler(1, 100);
    const take = (x: number, mode: Mode) => [...appendQuickSelectionStrokeSeeds(sampler, { x, y: 0 }, false, mode)];

    expect(take(0, 'add')).toHaveLength(1);
    expect(take(5, 'add')).toHaveLength(5);
    expect(take(0, 'add')).toEqual([]);
    // The reversal re-emits the revisited pixels once, and only once, in the new mode.
    expect(take(5, 'subtract').map(({ x }) => x)).toEqual([1, 2, 3, 4, 5]);
    expect(take(0, 'subtract').map(({ x }) => x)).toEqual([0]);
    expect(take(5, 'subtract')).toEqual([]);
    expect(take(0, 'add')).toHaveLength(5);
  });

  it('keeps arc-length spacing continuous across a reversal', () => {
    const steady = createQuickSelectionStrokeSeedSampler(8, 100);
    const flipping = createQuickSelectionStrokeSeedSampler(8, 100);
    const points = [5, 11, 17, 29, 30, 41].map((x) => ({ x, y: 0 }));

    points.forEach((point, index) => {
      Array.from(appendQuickSelectionStrokeSeeds(steady, point, index === points.length - 1, 'add'));
      const mode = index % 2 ? 'subtract' : 'add';
      Array.from(appendQuickSelectionStrokeSeeds(flipping, point, index === points.length - 1, mode));
      expect(flipping.centers).toEqual(steady.centers);
    });
  });

  it('refills the bounded cache after a reversal without exceeding its cap', () => {
    const sampler = createQuickSelectionStrokeSeedSampler(1, 100);
    const take = (x: number, mode: Mode) => [...appendQuickSelectionStrokeSeeds(sampler, { x, y: 0 }, true, mode)];
    take(0, 'add');
    take(5_000, 'add');
    expect(sampler.emittedPixels.size).toBe(4_096);

    take(5_001, 'subtract');
    expect(sampler.emittedPixels.size).toBe(1);
    expect(take(0, 'subtract').length).toBeGreaterThan(4_096);
    expect(sampler.emittedPixels.size).toBe(4_096);
  });

  it('does not start a new epoch for a seed stream that was never consumed', () => {
    const sampler = createQuickSelectionStrokeSeedSampler(1, 100);
    Array.from(appendQuickSelectionStrokeSeeds(sampler, { x: 0, y: 0 }, false, 'add'));
    Array.from(appendQuickSelectionStrokeSeeds(sampler, { x: 3, y: 0 }, false, 'add'));

    // A rejected stale event creates a stream and never reads it.
    appendQuickSelectionStrokeSeeds(sampler, { x: 9, y: 0 }, false, 'subtract');

    expect([...appendQuickSelectionStrokeSeeds(sampler, { x: 0, y: 0 }, false, 'add')]).toEqual([]);
  });
});
