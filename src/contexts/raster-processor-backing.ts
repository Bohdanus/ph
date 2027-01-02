import type { BitmapSource, Pos, Size } from './general-types.ts';
import type { ToolArgs } from './tool-types.ts';
import { eraser, produceBuiltinEraserCoverage, type EraserToolArgs } from '../tools/eraser.ts';
import { parseHexColorBytes } from '../util/smudge-linear-color.ts';
import { retireScratch } from './retire-scratch.ts';
import { readSelectionMove } from '../tools/moveSelection.ts';
import type { ToolProcessorDefinition } from '../tools/toolProcessors.ts';
import { captureRasterBacking, restoreRasterBacking } from './raster-backing.ts';

/** Eraser coverage must be measured independently of the sampled source alpha. */
export function restoreToolRasterBacking(
  backing: ReturnType<typeof captureRasterBacking>,
  processed: BitmapSource,
  bounds: Pos,
  patch: Partial<Pos> | undefined,
  processor: ToolProcessorDefinition,
  args: ToolArgs,
  size: Size
): BitmapSource {
  if (!backing) return processed;
  // It was given the backing and moved the pixels there.
  if (readSelectionMove(args)) return processed;
  if (args.toolName !== 'eraser') return restoreRasterBacking(backing, processed, bounds, patch);
  // A Background stroke paints instead of erasing, which leaves an opaque sheet opaque. Its coverage is
  // the same stroke without the colour.
  const { backgroundPaint, ...coverageArgs } = args as EraserToolArgs;
  // Returns the backing or an expansion of it, never the coverage.
  const restoreUnder = (coverage: BitmapSource) =>
    restoreRasterBacking(
      backing,
      processed,
      bounds,
      patch,
      coverage,
      backgroundPaint === undefined ? undefined : parseHexColorBytes(backgroundPaint)
    );
  // The built-in Eraser makes its own coverage on one canvas, which this call owns.
  if (Object.is(processor.imageProcessor, eraser)) {
    const coverage = produceBuiltinEraserCoverage(size, coverageArgs);
    try {
      return restoreUnder(coverage);
    } finally {
      retireScratch(coverage);
    }
  }
  // Another processor is handed an opaque source to erase. What it returns it may only be borrowing.
  const opaque = new OffscreenCanvas(size.width, size.height);
  try {
    const ctx = opaque.getContext('2d');
    if (!ctx) throw new Error('An eraser coverage context is required');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, size.width, size.height);
    const [coverage] = processor.imageProcessor({ bitmap: opaque, size })(coverageArgs);
    return restoreUnder(coverage);
  } finally {
    retireScratch(opaque);
  }
}
