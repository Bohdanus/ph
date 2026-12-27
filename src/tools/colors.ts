import { retireCanvas } from '../contexts/retire-canvas.ts';
import { buildColorsFilter, normalizeColorsFilterArgs } from './functions.ts';
import type { ProcessorToolParams } from './toolProcessors.ts';
import { requireCanvasFilter } from '../util/canvas-filter.ts';

export type ColorsToolArgs = { grayscale: number; sepia: number; saturation: number; toolName: 'color' };

/** Neutralize malformed values and clamp every control to its slider range. */
export function normalizeColorsToolArgs(args: ColorsToolArgs): ColorsToolArgs {
  return {
    ...args,
    ...normalizeColorsFilterArgs(args),
  };
}

export const colors =
  ({ bitmap, size }: ProcessorToolParams) =>
  (args: ColorsToolArgs) => {
    if (!bitmap) throw new Error('Color tool requires a source bitmap');

    requireCanvasFilter('color');
    const normalizedArgs = normalizeColorsToolArgs(args);

    const canvas = new OffscreenCanvas(size.width, size.height);
    try {
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('A 2D canvas context is required for Color adjustment');
      ctx.filter = buildColorsFilter(normalizedArgs);
      ctx.drawImage(bitmap, 0, 0);
      return [canvas];
    } catch (error) {
      // The result is still private. The caller only takes ownership on success.
      retireCanvas(canvas);
      throw error;
    }
  };
