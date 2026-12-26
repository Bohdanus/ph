import type { BitmapSource, Pos, Size } from './general-types.ts';
import type { ToolArgs } from './tool-types.ts';
import { eraser } from '../tools/eraser.ts';
import { finishDisposals } from './disposal-errors.ts';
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
  let restored: BitmapSource | undefined;
  try {
    const ctx = opaque.getContext('2d');
    if (!ctx) throw new Error('An eraser coverage context is required');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, size.width, size.height);
    const [coverage] = processor.imageProcessor({ bitmap: opaque, size })(args);
    // The built-in eraser transfers its newly allocated canvas. Other processors
    // have no such ownership contract and may return borrowed surfaces.
    if (
      Object.is(processor.imageProcessor, eraser) &&
      coverage instanceof OffscreenCanvas &&
      coverage !== opaque &&
      coverage !== processed &&
      coverage !== backing.canvas
    ) {
      ownedCoverage = coverage;
    }
    restored = restoreRasterBacking(backing, processed, bounds, patch, coverage);
    return restored;
  } finally {
    const scratch = [opaque, ownedCoverage].filter(
      (canvas): canvas is OffscreenCanvas => canvas !== undefined && canvas !== restored
    );
    try {
      finishDisposals(scratch.flatMap((canvas) => [
        () => { canvas.width = 0; },
        () => { canvas.height = 0; },
      ]));
    } catch (error) {
      // Cleanup must not discard a restored canvas or replace the restoration failure.
      try {
        console.warn('Eraser backing scratch retirement failed', error);
      } catch {
        // Diagnostic output is best effort too.
      }
    }
  }
}
