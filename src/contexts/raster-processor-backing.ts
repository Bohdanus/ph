import type { BitmapSource, Pos, Size } from './general-types.ts';
import type { ToolArgs } from './tool-types.ts';
import { eraser } from '../tools/eraser.ts';
import { retireCanvas } from './retire-canvas.ts';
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
  const opaque = new OffscreenCanvas(size.width, size.height);
  let ownedCoverage: OffscreenCanvas | undefined;
  try {
    const ctx = opaque.getContext('2d');
    if (!ctx) throw new Error('An eraser coverage context is required');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, size.width, size.height);
    const [coverage] = processor.imageProcessor({ bitmap: opaque, size })(args);
    // The built-in eraser allocates the canvas it returns. Another processor has
    // no such contract and may hand back a surface it only borrows.
    if (
      Object.is(processor.imageProcessor, eraser) &&
      coverage instanceof OffscreenCanvas &&
      coverage !== processed &&
      coverage !== backing.canvas
    ) {
      ownedCoverage = coverage;
    }
    // Returns the backing or an expansion of it, never either surface above.
    return restoreRasterBacking(backing, processed, bounds, patch, coverage);
  } finally {
    retireCanvas(opaque);
    if (ownedCoverage) retireCanvas(ownedCoverage);
  }
}
