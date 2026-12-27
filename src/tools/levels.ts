import { buildLevelsFilter, normalizeLevelsFilterArgs } from './functions.ts';
import type { ProcessorToolParams, ToolResult } from './toolProcessors.ts';
import { requireCanvasFilter } from '../util/canvas-filter.ts';
import { releaseCanvas } from '../util/release-canvas.ts';

export type LevelsToolArgs = { brightness: number; contrast: number; toolName: 'levels' };

/** Keep malformed and out-of-range values inside the Levels slider domain. */
export function normalizeLevelsToolArgs(args: LevelsToolArgs): LevelsToolArgs {
  return {
    ...args,
    ...normalizeLevelsFilterArgs(args),
  };
}

export const levels =
  ({ bitmap, size }: ProcessorToolParams) =>
  (args: LevelsToolArgs): ToolResult => {
    requireCanvasFilter('levels');
    const normalizedArgs = normalizeLevelsToolArgs(args);

    const canvas = new OffscreenCanvas(size.width, size.height);
    try {
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('A 2D canvas context is required for brightness and contrast');
      ctx.filter = buildLevelsFilter(normalizedArgs);
      ctx.drawImage(bitmap, 0, 0);
      return [canvas];
    } catch (error) {
      releaseCanvas(canvas);
      throw error;
    }
  };
