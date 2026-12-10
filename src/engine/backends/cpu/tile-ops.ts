/**
 * CPU tile operations for the render-worker prototype (PH-07, PEWORK-86).
 *
 * Samples are straight-alpha RGBA float32, 4 per pixel, row-major. Each operation changes RGB
 * only; alpha is copied through untouched. Float32 holds every value the RGBA8, RGBA16 and
 * RGBA16F storage formats can hold (see `roundTripsExactly` in contracts/raster.ts), so running
 * on the CPU never lowers a document's declared precision.
 *
 * `runTileOperation` works row by row and calls `checkpoint` between row bands, which is where a
 * cancellation takes effect. `applyTileOperationOracle` is the plain reference the tests compare
 * against; it must stay simple enough to trust by reading.
 */
import type { TileOperation, TilePayload } from '../../contracts/worker-protocol';

/** Reference implementation: one loop, no bands, no checkpoints. */
export function applyTileOperationOracle(op: TileOperation, input: TilePayload): TilePayload {
  const out = new Float32Array(input.pixels.length);
  for (let i = 0; i < input.pixels.length; i += 4) {
    for (let c = 0; c < 3; c++) {
      const v = input.pixels[i + c];
      out[i + c] = op.kind === 'invert-rgb' ? 1 - v : v * op.gain;
    }
    out[i + 3] = input.pixels[i + 3];
  }
  return { width: input.width, height: input.height, pixels: out };
}

export type TileRunOutcome =
  { status: 'done'; output: TilePayload } | { status: 'cancelled' } | { status: 'non-finite'; index: number };

export type TileRunOptions = {
  /** Rows processed between checkpoints. */
  bandRows?: number;
  /**
   * Called after each band with the rows finished so far. Resolve to `false` to stop; the
   * operation then returns `cancelled` and its partial output is dropped.
   */
  checkpoint?: (completedRows: number, totalRows: number) => boolean | Promise<boolean>;
};

/**
 * Runs `op` over `input` into a new buffer, band by band. Returns `non-finite` (and no output)
 * if any result sample is NaN or infinite, so a bad result is never accepted.
 */
export async function runTileOperation(
  op: TileOperation,
  input: TilePayload,
  options: TileRunOptions = {}
): Promise<TileRunOutcome> {
  const { width, height, pixels } = input;
  const bandRows = Math.max(1, Math.floor(options.bandRows ?? 16));
  const out = new Float32Array(pixels.length);
  const rowStride = width * 4;
  for (let row = 0; row < height; row += bandRows) {
    const end = Math.min(height, row + bandRows) * rowStride;
    for (let i = row * rowStride; i < end; i += 4) {
      for (let c = 0; c < 3; c++) {
        out[i + c] = op.kind === 'invert-rgb' ? 1 - pixels[i + c] : pixels[i + c] * op.gain;
        // Checked after the float32 store: a product finite as a double can still round to
        // infinity in float32 (3e38 x 10).
        if (!Number.isFinite(out[i + c])) return { status: 'non-finite', index: i + c };
      }
      const a = pixels[i + 3];
      if (!Number.isFinite(a)) return { status: 'non-finite', index: i + 3 };
      out[i + 3] = a;
    }
    const completed = Math.min(height, row + bandRows);
    if (options.checkpoint && !(await options.checkpoint(completed, height))) return { status: 'cancelled' };
  }
  return { status: 'done', output: { width, height, pixels: out } };
}
